/**
 * Constructing the live `Agent` a sub-agent runs on.
 *
 * The sub-agent hub (tools/task-hub.ts) owns the delegation protocol — who
 * may spawn whom, how results are formatted, how a parent is notified — but
 * it must not know how an agent is assembled: `tools/` defines what a tool
 * *is*, and `ai/` runs the model loop. Building an `Agent` there put a second
 * construction site beside `agent/factory.ts` in a layer that has no business
 * owning one (the same reason the factory owns the main agent's wiring).
 *
 * This module is that seam. The hub hands over the decisions it owns (which
 * model, which tools, which prompt) and gets back a started-shaped agent; the
 * `Agent` class stays private to `agent/`.
 */
import { Agent } from "./../ai/agent.ts";
import type { AgentEvent, AgentTool } from "../ai/agent-types.ts";
import type { Model } from "../ai/catalog.ts";
import { WORK_COMPACTION_STYLE } from "../ai/compaction-style.ts";
import { ContextCompactor } from "../ai/context-compaction.ts";
import { toLlmMessages } from "../ai/llm-view.ts";
import type { StreamFn } from "../ai/transport.ts";
import type { AgentMessage, ToolCall } from "../domain/message.ts";
import type { Api } from "../domain/model.ts";

import type { ThinkingLevel } from "../shared/mod.ts";
import type { CompactionPolicyInput } from "../shared/settings-keys.ts";

/** What one sub-agent's agent is built from. */
export interface SubagentAgentInit {
  /** The id the sub-agent answers to (its own, not its parent's). */
  id: string;
  model: Model<Api>;
  systemPrompt: string;
  /** Messages the sub-agent starts with. The producers are the skill catalog
   * seed and the lent-folder note (see tools/subagent-spawn.ts): a sub-agent
   * has no context providers of its own, so what it must know about its
   * session has to arrive here. */
  messages: AgentMessage[];
  /** The sub-agent's tool set, already converted to the runtime's type. */
  tools: AgentTool[];
  thinkingLevel: ThinkingLevel;
  streamFn: StreamFn;
  /** Ends the run after the turn in which a one-shot sub-agent's reply tool
   * accepted its result (see ai/agent.ts). Omitted → the model decides when
   * the run ends. */
  endAfterToolCalls?: (calls: readonly ToolCall[]) => boolean;
}

/** A built sub-agent agent, plus the pieces the hub has to hold on to. */
export interface SubagentAgent {
  agent: Agent;
  /** Condenses the sub-agent's history between steps. The checkpoint is
   * written to the store through the caller's `insert` hook before the
   * in-memory transcript moves, exactly like the main agent's. */
  compactor: ContextCompactor;
}

/**
 * Build one sub-agent's agent.
 *
 * The hub passes everything that differs per sub-agent; this module owns what
 * every sub-agent agent has in common — the notification conversion, the
 * per-step compaction seam and the transcript splice.
 */
export function createSubagentAgent(
  init: SubagentAgentInit,
  hooks: {
    /** The sub-agent's history compaction, called between steps. */
    beforeStep: (signal: AbortSignal) => Promise<void>;
    /** Write the checkpoint row for a message about to be inserted at view
     * position `index`. Called BEFORE the in-memory splice: a failed write
     * throws and leaves the transcript exactly as it was (durable first,
     * the rule the main agent's TranscriptStore follows too). */
    insert: (index: number, message: AgentMessage) => void;
    /** The compaction tuning read from the settings store. */
    compactionPolicy?: () => CompactionPolicyInput;
  },
): SubagentAgent {
  const agent = new Agent({
    initialState: {
      systemPrompt: init.systemPrompt,
      model: init.model,
      tools: init.tools,
      messages: init.messages,
      thinkingLevel: init.thinkingLevel,
    },
    streamFn: init.streamFn,
    sessionId: init.id,
    // Steered notifications must reach the sub-agent's LLM as user messages
    // (the default conversion would drop their role).
    convertToLlm: (messages: AgentMessage[]) => toLlmMessages(messages),
    // Sub-agents run their own long tool chains, so they condense their
    // history like the main agent: same seam, same budgets.
    beforeStep: hooks.beforeStep,
    ...(init.endAfterToolCalls === undefined
      ? {}
      : { endAfterToolCalls: init.endAfterToolCalls }),
  });
  const compactor = new ContextCompactor({
    model: init.model,
    systemPrompt: () => agent.state.systemPrompt,
    tools: () => agent.state.tools,
    streamFn: init.streamFn,
    sessionId: init.id,
    style: WORK_COMPACTION_STYLE,
    ...(hooks.compactionPolicy !== undefined
      ? { policy: hooks.compactionPolicy }
      : {}),
    // The row lands first (the host's ledger), then the view the loop reads
    // moves with it; a failed write throws out of here with both untouched.
    insert: (index, message) => {
      hooks.insert(index, message);
      agent.state.messages.splice(index, 0, message);
    },
  });
  return { agent, compactor };
}

/** Forward an agent event to the hub (re-exported so the hub needs no
 * second import of ai/types). */
export type { AgentEvent };
