/**
 * What the agent list's event stream sends (the server's
 * `/stella/agent-list/events` and the web's sidebar).
 *
 * The sidebar used to learn what the other conversations said by re-reading
 * the list every 30 seconds: the open conversation's row updated on arrival,
 * but a routine's post, a second window, or another device's message waited
 * for the next read. This stream closes that gap for the rows the client is
 * not looking at.
 *
 * The frames are a whole list or a whole row's preview, never a delta: a
 * client replaces what it holds with what it is given, so a frame that
 * arrives after a missed one cannot leave half a row behind. The stream is
 * not replayed either — a client that reconnects re-reads the list
 * (`GET /stella/agents`), and the 30-second read stays as the fallback for
 * whatever this stream cannot see.
 *
 * Frontend-safe (the web imports it through `@lumisca/core/shared`).
 */
import type { StellaAgentSummary, StellaPreview } from "./stella-preview.ts";

export type StellaAgentListEvent =
  /** The list's shape or a row's own facts changed: an agent was created,
   * renamed, switched on or off, or deleted. The read is taken when the
   * frame is built, so it says what the list says at that moment. */
  | { type: "agents"; agents: StellaAgentSummary[] }
  /** One conversation's newest entry changed: a message landed, or a rewind
   * took messages back. Only the preview travels — the rest of the row is
   * unchanged, and a client that holds no row for this agent does not invent
   * one (the name and the picture are the `agents` frame's to bring). */
  | {
      type: "agent_preview";
      agentId: string;
      preview: StellaPreview | null;
      /** Replies newer than the reader's last visit; pushed with the
       * preview because a new reply changes both facts at once. */
      unread: number;
    };
