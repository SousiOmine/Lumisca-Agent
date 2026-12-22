import { CoreError } from "../errors.ts";
import {
  boolean,
  integer,
  object,
  optional,
  string,
  type Tool,
  type ToolResult,
} from "../ports/tool.ts";
import { requireIntegerInRange, requireOneOf } from "../ports/validate.ts";
import type { SubagentType } from "../shared/mod.ts";
import {
  TOOL_SEND_MESSAGE,
  TOOL_TASK,
  TOOL_TASK_OUTPUT,
} from "../shared/mod.ts";
import { formatTaskOutput } from "./subagent-format.ts";
import type { SubagentHub } from "./subagent-registry.ts";

// --- tools -------------------------------------------------------------------

/** Sub-agent kinds the task tool accepts, in the order it documents them. */
const SUBAGENT_TYPES: readonly SubagentType[] = ["general", "explore"];

/** The longest reply schema accepted, in JSON characters: a schema is sent
 * to the sub-agent as a tool definition, so an enormous one would crowd
 * every request of its run. */
export const MAX_REPLY_SCHEMA_CHARS = 16_000;

const taskSchema = object({
  subagent_type: string(
    'The kind of sub-agent to launch: "general" (full coding agent) or "explore" (read-only research)',
  ),
  description: string(
    "A short (3-5 word) description of the work, shown in the UI",
  ),
  prompt: string(
    "Complete, self-contained instructions for the sub-agent. It starts " +
      "with no context, so include every fact it needs.",
  ),
  wait: optional(
    boolean(
      "Wait until the sub-agent finishes and return its report in this " +
        "result instead of a background notification (default false)",
    ),
  ),
  once: optional(
    boolean(
      "With wait: archive the sub-agent once it settles, so the task list " +
        "no longer shows it (default false)",
    ),
  ),
  schema: optional(
    object(
      {},
      {
        additionalProperties: true,
        description:
          'With wait or once: a JSON Schema of an object (type: "object"). ' +
          "The sub-agent gets a reply tool and answers with an object " +
          "matching this schema; the call returns { result }.",
      },
    ),
  ),
});

/** Build the tool that starts a sub-agent. The agent runs in the background
 * and the tool returns immediately, so the caller can keep working; the
 * result arrives later as a "[Task ...]" notification (or via
 * task_output). */
export function createTaskTool(
  hub: SubagentHub,
  agentId: string,
  depth: number,
): Tool<typeof taskSchema> {
  return {
    name: TOOL_TASK,
    label: "Task",
    description:
      "Start a sub-agent on one self-contained job and return its id at " +
      "once; it runs in the background and cannot see this conversation, so " +
      "the prompt carries every fact it needs. The outcome arrives as a " +
      "`[Task <id> ...]` notification or through `task_output`. Call it once " +
      "per part in the same turn to run independent parts in parallel. " +
      "With `wait: true` the call itself returns the finished report instead " +
      "(nothing is notified); `once: true` waits too and archives the " +
      "sub-agent; `schema` (with wait or once) gives it a reply tool and " +
      "returns its structured `{ result }`.",
    parameters: taskSchema,
    execute: (_toolCallId, params, signal): Promise<ToolResult> => {
      const subagentType = requireOneOf(
        "subagent_type",
        params.subagent_type,
        SUBAGENT_TYPES,
      );
      const waits = params.wait === true || params.once === true;
      const schema = params.schema as Record<string, unknown> | undefined;
      if (schema !== undefined) {
        if (!waits) {
          throw new CoreError(
            "schema needs wait or once: set wait: true (or once: true) " +
              "to receive the structured result",
            "invalid",
          );
        }
        if (schema.type !== "object") {
          throw new CoreError(
            'schema must be a JSON Schema of an object (type: "object")',
            "invalid",
          );
        }
        const size = JSON.stringify(schema).length;
        if (size > MAX_REPLY_SCHEMA_CHARS) {
          throw new CoreError(
            `schema is ${size} characters; the limit is ` +
              `${MAX_REPLY_SCHEMA_CHARS}. Shorten it.`,
            "invalid",
          );
        }
      }
      const info = hub.spawn(
        agentId,
        depth,
        subagentType,
        params.description,
        params.prompt,
        {
          ...(params.once === true ? { once: true } : {}),
          ...(schema === undefined ? {} : { schema }),
        },
      );
      if (!waits) {
        return Promise.resolve({
          content: [
            {
              type: "text",
              text:
                `Task started: ${info.agentId} (${info.subagentType}) — ${info.description}\n` +
                `It runs in the background: continue with other work. Its ` +
                `completion arrives as a "[Task ${info.agentId} ...]" ` +
                `notification; check progress with task_output or reach it with ` +
                `send_message.`,
            },
          ],
          details: { ...info },
        });
      }
      return (async () => {
        // Waiting with timeout 0: until it settles or this run aborts (the
        // registry cancels the waiter on abort).
        const settled = await hub.wait(info.agentId, agentId, 0, signal);
        if (schema === undefined) {
          return {
            content: [{ type: "text", text: formatTaskOutput(settled) }],
            details: { ...settled },
          };
        }
        if (settled.result === undefined) {
          return {
            content: [
              {
                type: "text",
                text:
                  `Task ${info.agentId} (${info.description}) settled as ` +
                  `${settled.status} without calling the reply tool: no ` +
                  "structured result.\n" +
                  formatTaskOutput(settled),
              },
            ],
            details: { ...settled },
          };
        }
        return {
          content: [
            {
              type: "text",
              text:
                `Task ${info.agentId} (${info.description}) finished.\n` +
                `Result:\n${JSON.stringify(settled.result, null, 2)}`,
            },
          ],
          details: { ...settled },
        };
      })();
    },
  };
}

/** The task-family tools of one agent: send_message always, plus the task and
 * task_output tools when it may delegate (`canDelegate` is the depth limit;
 * send_message is how agents communicate at any depth). The parent (main)
 * agent gets all three. */
export function createTaskFamilyTools(
  hub: SubagentHub,
  agentId: string,
  depth: number,
  canDelegate: boolean,
): Tool[] {
  const tools: Tool[] = [createSendMessageTool(hub, agentId)];
  if (canDelegate) {
    tools.push(createTaskTool(hub, agentId, depth));
    tools.push(createTaskOutputTool(hub, agentId));
  }
  return tools;
}

const taskOutputSchema = object({
  agent_id: string(
    "The id of the sub-agent (returned by the task tool when it was started)",
  ),
  wait: optional(
    boolean(
      "Wait until the agent finishes instead of returning immediately (default false)",
    ),
  ),
  timeout_sec: optional(
    integer(
      "With wait: how long to wait in seconds before returning the current state (default 30, max 300)",
    ),
  ),
});

/** Build the tool that reports on a sub-agent: its status and, when
 * settled, its final report; while running, the tail of its live response.
 * `wait: true` blocks the caller until the agent settles (bounded by
 * `timeout_sec`, and settled by the caller's run abort). */
export function createTaskOutputTool(
  hub: SubagentHub,
  agentId: string,
): Tool<typeof taskOutputSchema> {
  return {
    name: TOOL_TASK_OUTPUT,
    label: "Task Output",
    description:
      "Report one sub-agent: its status and either its final report or the " +
      "tail of its live response. `wait: true` blocks until it settles or " +
      "`timeout_sec` elapses. A report ending inside a tool call is marked " +
      "`[warning]`; a failed run keeps what it produced under `[partial " +
      "output before the failure]`.",
    parameters: taskOutputSchema,
    async execute(_toolCallId, params, signal): Promise<ToolResult> {
      const timeoutSec = requireIntegerInRange(
        "timeout_sec",
        params.timeout_sec ?? 30,
        1,
        300,
      );
      const info =
        params.wait === true
          ? await hub.wait(params.agent_id, agentId, timeoutSec, signal)
          : hub.info(params.agent_id);
      return {
        content: [{ type: "text", text: formatTaskOutput(info) }],
        details: { ...info },
      };
    },
  };
}

const sendMessageSchema = object({
  to: string(
    'The id of the agent to message. Use "parent" to reach the agent that started this one.',
  ),
  summary: string("A short (5-10 word) summary of the message"),
  message: string("The full message text"),
});

/** Build the tool that sends a message to another agent (mesh: the main
 * agent or any sub-agent of the session's tree). The recipient sees it as a
 * "[Message from ...]" notification on its next step. */
export function createSendMessageTool(
  hub: SubagentHub,
  agentId: string,
): Tool<typeof sendMessageSchema> {
  return {
    name: TOOL_SEND_MESSAGE,
    label: "Send Message",
    description:
      "Send a message to another agent of this session. `to` is an agent " +
      'id, or "parent" for the one that started this agent. It arrives as a ' +
      '"[Message from ...]" notification; the answer comes back separately.',
    parameters: sendMessageSchema,
    execute: (_toolCallId, params): Promise<ToolResult> => {
      const { deliveredTo } = hub.sendMessage(
        agentId,
        params.to,
        params.summary,
        params.message,
      );
      return Promise.resolve({
        content: [
          {
            type: "text",
            text: `Message sent to ${deliveredTo}: ${params.summary}`,
          },
        ],
        details: { from: agentId, to: deliveredTo, summary: params.summary },
      });
    },
  };
}
