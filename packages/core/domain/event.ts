import type {
  AskQuestion,
  SubagentStatus,
  SubagentType,
  TodoPhase,
} from "../shared/mod.ts";
import type { AgentMessage, CheckpointMessage } from "./message.ts";
import type { SessionInfo } from "./session.ts";
import type { FolderShare } from "./share.ts";

/**
 * How a client tells two messages of one transcript apart: the role and the
 * timestamp the message was stamped with, plus the tool call id for a tool
 * result and the publishing provider for a context snapshot. Both exist
 * because a millisecond is not unique: parallel tool results finish together,
 * and the dynamic contexts are published in one loop (see
 * SessionAgent.publishContexts). The web calls this a message key; the
 * transcript windows name their cursor with it, and a rewind reports what it
 * removed by it.
 */
export interface MessageIdentity {
  role: string;
  timestamp: number;
  toolCallId?: string;
  provider?: string;
  /** Set on a notification: its NotificationKind, so a visible "agent"
   * message can be told from the model-only notifications around it. */
  kind?: string;
}

/** Events emitted by the core and forwarded to any client (WebSocket, HTTP). */
export type ClientEvent =
  | { type: "session_created"; session: SessionInfo }
  | { type: "agent_start"; sessionId: string }
  | { type: "message_start"; sessionId: string; message: AgentMessage }
  | { type: "message_delta"; sessionId: string; delta: string }
  | { type: "message_end"; sessionId: string; message: AgentMessage }
  /** The assistant message that was streaming is not a reply: its app card
   * did not parse, so the server took it back before persisting it and asks
   * the model to write it again (see agent/app-card-repair.ts). Clients drop
   * the streaming text and the card drawn from `ui_delta`; the run keeps
   * going. */
  | { type: "message_discarded"; sessionId: string }
  | {
      type: "tool_start";
      sessionId: string;
      toolCallId: string;
      toolName: string;
      args: unknown;
    }
  /** A tool call finished running. The outcome is carried by the toolResult
   * message (`message_end`), not by this event — the event only clears the
   * tool line's running state. */
  | {
      type: "tool_end";
      sessionId: string;
      toolCallId: string;
      toolName: string;
    }
  /** A fragment of an app card being written into a reply. `delta` is the
   * JSON appended since the previous fragment of the same card, and the id
   * names the card; the finished message carries the whole spec and replaces
   * whatever a client drew from these.
   *
   * Only a stream whose client does not receive the text is fed these
   * (stella): code mode's client cuts the card out of the text it has. */
  | {
      type: "ui_delta";
      sessionId: string;
      toolCallId: string;
      delta: string;
    }
  /** The message that was drawing an app card ended without becoming a
   * message a client sees (the turn stopped to call a tool, so it was
   * narration). What was drawn from `ui_delta` goes. */
  | { type: "ui_end"; sessionId: string }
  /** The run ended (it replied, stopped, or was aborted). `reply` is the
   * beginning of what this run said to the user — the text a notification
   * shows in place of "finished", capped by the core (see
   * agent/run-reply.ts). Absent for a run that said nothing: a silent turn
   * (`NO_RESPONSE`), a run that ended before replying, or a message that
   * carried only a card or files.
   *
   * `silent` marks the end of a routine that said nothing and was removed
   * from the conversation (see agent/routine-run.ts). There is nothing to
   * open the app for, so clients do not notify it; the event still ends the
   * run they are drawing. */
  | {
      type: "agent_end";
      sessionId: string;
      reply?: string;
      silent?: boolean;
    }
  | { type: "session_error"; sessionId: string; message: string }
  /** The transcript was rewound from a user message onward. `removed` is
   * the exact list of messages deleted (memory + database); clients drop
   * those identities from the view and remember them so a later resync
   * cannot resurrect them. */
  | {
      type: "messages_truncated";
      sessionId: string;
      removed: MessageIdentity[];
    }
  /** Older history was condensed into a checkpoint message because the
   * conversation reached the model's request limit (see
   * ai/context-compaction.ts). The checkpoint was INSERTED immediately
   * before `before`: every message stays in the transcript (and in the
   * database), and the model's view now starts after the checkpoint —
   * clients show the row where it sits without dropping anything.
   *
   * The position is an identity, not an index: clients hold a WINDOW of the
   * transcript (see session/transcript-window.ts), so an index would not say
   * where the row belongs in what they have. Unlike `messages_truncated` this
   * arrives while a run keeps streaming: it never clears the run state. */
  | {
      type: "messages_checkpoint";
      sessionId: string;
      before: MessageIdentity;
      message: CheckpointMessage;
    }
  /** The session title changed (e.g. auto-generated from the first
   * message by the fast model). Clients update the displayed name. */
  | { type: "session_renamed"; sessionId: string; name: string }
  /** The agent asked the user a question (the ask tool). The run waits
   * for the answer; clients show the questions in the UI and post the
   * answers back via the answer endpoint. */
  | {
      type: "question";
      sessionId: string;
      toolCallId: string;
      questions: AskQuestion[];
    }
  /** The answer to a `question` was taken, so the card can go now. Clients
   * must not wait for the tool call to end: in the scripting tool call the
   * ask is a nested call of `execute`, and nested calls emit no `tool_end`
   * — the card would otherwise stay up until the whole run ends, which reads
   * as "the answer did nothing". The tool call itself keeps running. */
  | { type: "question_end"; sessionId: string; toolCallId: string }
  /** The todo plan of a session changed (the todo tool): the full plan is
   * carried so clients can replace their view idempotently (resync-safe).
   * Emitted on every mutation (plan / update / clear). */
  | { type: "todo"; sessionId: string; todos: TodoPhase[] }
  /** The folders lent to this session from the user's own computer changed
   * (lent, withdrawn or expired — see share/hub.ts). The whole list travels,
   * the same contract as `todo`: a client replaces what it shows, so a frame
   * that arrives after a reconnect cannot leave half a list behind. */
  | { type: "shares"; sessionId: string; shares: FolderShare[] }
  /** The agent handed the machine's screen to the user (`vm_ask_user`) and
   * the run is blocked until they finish. Clients make the screen pane
   * interactive while it lasts; the resync snapshot carries the same
   * pending handover (`handover` events are never replayed).
   *
   * `expiresAt` is when the wait ends on its own (epoch ms): the hub closes
   * the hand-over and hands the run back a "the user did not come" result,
   * so an absent user never parks the conversation for good. */
  | {
      type: "handover";
      sessionId: string;
      toolCallId: string;
      reason: string;
      instructions: string | null;
      expiresAt: number;
    }
  /** The handover ended (the user finished, the run was aborted, or the
   * session closed). `note` is what the user reported doing, empty when
   * they only pressed done. Clients stop accepting input on the screen. */
  | {
      type: "handover_end";
      sessionId: string;
      toolCallId: string;
      note: string;
    }
  /** The agent asked the user for an environment variable's value
   * (`vm_env`) and the run is blocked until they answer. Clients show a
   * dialog; the value is posted back to the conversation's env endpoint and
   * goes straight into the machine — it is never part of this event, of the
   * tool call, or of the tool's result.
   *
   * `exists` says the name already has a value, so the dialog can tell the
   * user the entry is being replaced. `expiresAt` is when the wait ends on
   * its own (epoch ms), the same contract as the screen hand-over. */
  | {
      type: "env_request";
      sessionId: string;
      toolCallId: string;
      name: string;
      exists: boolean;
      expiresAt: number;
    }
  /** The request ended: the value was stored, the user declined, or the
   * deadline passed. Clients close the dialog. */
  | {
      type: "env_request_end";
      sessionId: string;
      toolCallId: string;
      outcome: "set" | "declined" | "timed_out";
    }
  /** The agent asked the user to lend a folder from their computer
   * (`share_request`) and the run is blocked until they do, refuse, or the
   * deadline passes. Clients show a card whose button opens the folder
   * dialog; the answer posts back to the conversation's share endpoints.
   *
   * `reason` is the agent's own sentence, and the only part of the card a
   * reader cannot guess. */
  | {
      type: "share_request";
      sessionId: string;
      toolCallId: string;
      kind: "lend";
      reason: string;
      expiresAt: number;
    }
  /** The agent asked the desktop app to withdraw one lent folder
   * (`share_disconnect`). No card: the page forwards this to the shell,
   * which owns the loan, and posts what happened. `id` is the grant the
   * shell's `share/revoke` takes; `name` is the folder's `/lend` name. */
  | {
      type: "share_request";
      sessionId: string;
      toolCallId: string;
      kind: "disconnect";
      id: string;
      name: string;
      expiresAt: number;
    }
  /** The folder request ended: a folder was lent, the user declined, the app
   * withdrew the loan, the shell refused, or the deadline passed. */
  | {
      type: "share_request_end";
      sessionId: string;
      toolCallId: string;
      outcome: "lent" | "declined" | "disconnected" | "failed" | "timed_out";
    }
  /** A sub-agent task started (the task tool). Clients add it to the tasks
   * panel; its live response arrives as `task_delta` events. */
  | {
      type: "task_start";
      sessionId: string;
      agentId: string;
      parentAgentId: string;
      subagentType: SubagentType;
      description: string;
    }
  /** A chunk of a sub-agent's live response. Clients append it to the
   * task's view; the stream restarts after a reload (deltas are not
   * replayed, the resync endpoint carries only the tail). */
  | { type: "task_delta"; sessionId: string; agentId: string; delta: string }
  /** A sub-agent task finished, failed, or was aborted. Clients update the
   * task's status in the panel. */
  | {
      type: "task_end";
      sessionId: string;
      agentId: string;
      status: SubagentStatus;
    }
  /** A background command started (the async_bash tool). Clients add it to
   * the background panel; its live output arrives as `background_delta`
   * events. */
  | {
      type: "background_start";
      sessionId: string;
      commandId: string;
      pid: number;
      command: string;
      cwd: string;
      startedAt: number;
    }
  /** A chunk of a background command's decoded output. Clients append it to
   * the command's view; the stream restarts after a reload (deltas are not
   * replayed, the resync endpoint carries only the tail). */
  | {
      type: "background_delta";
      sessionId: string;
      commandId: string;
      delta: string;
    }
  /** A background command finished, was killed, or timed out. Clients update
   * the command's status in the panel; `tail` is the final output tail. */
  | {
      type: "background_end";
      sessionId: string;
      commandId: string;
      state: "finished" | "killed";
      exitCode?: number;
      finishedAt: number;
      tail: string;
    }
  /** The hub's event stream to one peer closed or (re)opened. The hub
   * relays each peer's stream to its UI clients; while that relay is down
   * the peer's sessions miss events (an `agent_end`, a tool result, a todo
   * mutation) and nothing else would tell a client watching one of them.
   * `connected: false` announces the gap, `connected: true` says the relay
   * is back — clients then re-read the snapshots of that peer's open
   * sessions. Peer-scoped, not session-scoped: it carries no sessionId. */
  | { type: "peer_stream"; peerId: string; connected: boolean }
  /** The stella agents list changed outside a conversation: an agent was
   * created, renamed, switched on or off, or deleted. The list itself is not
   * carried — the agent-list stream answers with a full read when it hears
   * this (see the web's useStellaAgents), so a client that missed the event
   * is corrected by the read rather than by a delta it would have to apply.
   * Not session-scoped, like `peer_stream`: no conversation was spoken in. */
  | { type: "stella_agents_changed" };
