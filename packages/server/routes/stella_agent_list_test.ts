/**
 * What the agent list's stream sends for one core event.
 *
 * The sidebar's rows are the list read's answer; this stream is what moves
 * them between reads. Two rules are worth pinning: a message becomes the
 * row's second line only through the conversation's own projection (so the
 * list cannot show what the conversation would not draw), and a rewound
 * conversation is re-read rather than derived from the message that is gone.
 */
import { test } from "bun:test";
import type { AgentMessage, ClientEvent } from "@lumisca/core";
import { fauxAssistantMessage } from "@lumisca/core";
import type { StellaAgentSummary, StellaPreview } from "@lumisca/core/shared";
import { assertEquals } from "@std/assert";
import { agentListFramesOf } from "./stella.ts";

const summary = (id: string, name = id): StellaAgentSummary => ({
  id,
  name,
  icon: "",
  model: null,
  disabledAt: null,
  updatedAt: 0,
  createdAt: 0,
  preview: null,
  unread: 0,
});

function source(options: {
  agents?: StellaAgentSummary[];
  agentOf?: (sessionId: string) => string | undefined;
  preview?: (agentId: string) => StellaPreview | null;
  unread?: (agentId: string) => number;
}) {
  return {
    listStellaAgentSummaries: () => options.agents ?? [],
    stellaAgentOfSession: options.agentOf ?? (() => "a1"),
    stellaAgentPreview: options.preview ?? (() => null),
    stellaAgentUnread: options.unread ?? (() => 0),
  };
}

function assistant(message: string, timestamp = 500): AgentMessage {
  return fauxAssistantMessage(message, { timestamp });
}

function user(message: string, timestamp = 400): AgentMessage {
  return { role: "user", content: message, timestamp };
}

function messageEnd(message: AgentMessage, sessionId = "s1"): ClientEvent {
  return { type: "message_end", sessionId, message };
}

test("a message becomes the row's second line, folded to one line", () => {
  const frames = agentListFramesOf(
    messageEnd(assistant("## Done\n\nthe file is **written**")),
    source({}),
  );
  assertEquals(frames, [
    {
      type: "agent_preview",
      agentId: "a1",
      preview: { kind: "text", text: "Done the file is written", at: 500 },
      unread: 0,
    },
  ]);
});

test("a message's frame carries the unread count with the preview", () => {
  const frames = agentListFramesOf(
    messageEnd(assistant("hello")),
    source({ unread: () => 3 }),
  );
  assertEquals(frames, [
    {
      type: "agent_preview",
      agentId: "a1",
      preview: { kind: "text", text: "hello", at: 500 },
      unread: 3,
    },
  ]);
});

test("a prompt is the row's second line too", () => {
  const frames = agentListFramesOf(
    messageEnd(user("make it faster")),
    source({}),
  );
  assertEquals(frames, [
    {
      type: "agent_preview",
      agentId: "a1",
      preview: { kind: "text", text: "make it faster", at: 400 },
      unread: 0,
    },
  ]);
});

test("a message the conversation does not draw says nothing", () => {
  // An empty `send_chat` row (a call with no words): the conversation has
  // no bubble for it, so the row must not speak for it either.
  const frames = agentListFramesOf(messageEnd(assistant("")), source({}));
  assertEquals(frames, []);
});

test("a code-mode session names no agent and sends nothing", () => {
  const frames = agentListFramesOf(
    messageEnd(assistant("hello"), "code-session"),
    source({ agentOf: () => undefined }),
  );
  assertEquals(frames, []);
});

test("a rewind re-reads the row instead of deriving it", () => {
  // The deleted message is all the client heard about; what is left has to
  // come from the store, and it may be nothing at all.
  const frames = agentListFramesOf(
    { type: "messages_truncated", sessionId: "s1", removed: [] },
    source({ preview: () => null }),
  );
  assertEquals(frames, [
    { type: "agent_preview", agentId: "a1", preview: null, unread: 0 },
  ]);
});

test("a row's own facts arrive as the whole list", () => {
  const agents = [summary("a1", "Renamed")];
  const frames = agentListFramesOf(
    { type: "stella_agents_changed" },
    source({ agents }),
  );
  assertEquals(frames, [{ type: "agents", agents }]);
});

test("anything else adds no frame", () => {
  const frames = agentListFramesOf(
    { type: "agent_end", sessionId: "s1" },
    source({}),
  );
  assertEquals(frames, []);
});
