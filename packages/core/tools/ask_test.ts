import { test } from "bun:test";
import { assert, assertEquals, assertRejects } from "@std/assert";
import type { ClientEvent } from "../domain/event.ts";
import { toolText } from "../test-utils.ts";
import { AskHub, createAskTool } from "./ask.ts";

/** A hub whose emitted events are recorded, so tests can observe the
 * `question` event and resolve the ask as the HTTP layer would. */
function makeHub() {
  const events: ClientEvent[] = [];
  const hub = new AskHub("session-1", (event) => events.push(event));
  return { hub, events };
}

/** The tool call id the tests execute with. */
const TOOL_CALL_ID = "call-1";

test("ask emits a question event and resolves with the answers", async () => {
  const { hub, events } = makeHub();
  const tool = createAskTool(hub);
  const questions = [
    {
      id: "q1",
      question: "Which language?",
      options: [{ label: "Rust" }, { label: "Node" }],
    },
  ];
  const promise = tool.execute(TOOL_CALL_ID, { questions }, undefined);

  // The event goes out immediately; the run waits for the answer.
  const event = events[0] as Extract<ClientEvent, { type: "question" }>;
  assertEquals(event.type, "question");
  assertEquals(event.sessionId, "session-1");
  assertEquals(event.toolCallId, TOOL_CALL_ID);
  assertEquals(event.questions, questions);

  hub.answer(TOOL_CALL_ID, [{ id: "q1", values: ["Rust"] }]);
  const result = await promise;
  assertEquals(
    toolText(result),
    "Answers from the user:\n- Which language?: Rust",
  );
  assertEquals(result.details, { answers: [{ id: "q1", values: ["Rust"] }] });

  // The card closes on the answer, not on the tool call's end: an ask nested
  // in an `execute` program has no `tool_end` of its own.
  const end = events[1] as Extract<ClientEvent, { type: "question_end" }>;
  assertEquals(end.type, "question_end");
  assertEquals(end.sessionId, "session-1");
  assertEquals(end.toolCallId, TOOL_CALL_ID);
});

test("pendingQuestions lists the asks that are still waiting", async () => {
  const { hub } = makeHub();
  const questions = [
    {
      id: "q1",
      question: "Which language?",
      options: [{ label: "Rust" }, { label: "Node" }],
    },
  ];
  assertEquals(hub.pendingQuestions(), []);

  // The resync snapshot reads this: a client that (re)connects while the
  // run is blocked on an ask must be able to show the questions again.
  const pending = hub.ask("call-1", questions);
  assertEquals(hub.pendingQuestions(), [{ toolCallId: "call-1", questions }]);

  // Answering (or the run being torn down) removes the ask from the list.
  hub.answer("call-1", [{ id: "q1", values: ["Rust"] }]);
  assertEquals(hub.pendingQuestions(), []);
  await pending;

  const rejected = hub.ask("call-2", questions);
  hub.rejectAll();
  assertEquals(hub.pendingQuestions(), []);
  await assertRejects(() => rejected);
});

test("rejectAll can keep an ACP permission ask alive across a run end", async () => {
  const { hub } = makeHub();
  const questions = [
    {
      id: "q1",
      question: "Allow?",
      options: [{ label: "Allow" }, { label: "Deny" }],
    },
  ];
  const acp = hub.ask("acp:acp-1:1", questions);
  const run = hub.ask("call-1", questions);
  hub.rejectAll((id) => id.startsWith("acp:"));
  assertEquals(
    hub.pendingQuestions().map((q) => q.toolCallId),
    ["acp:acp-1:1"],
  );
  await assertRejects(() => run);
  hub.answer("acp:acp-1:1", [{ id: "q1", values: ["Allow"] }]);
  await acp;
});

test("cancel withdraws one pending ask without touching the others", async () => {
  const { hub, events } = makeHub();
  const questions = [
    {
      id: "q1",
      question: "Which language?",
      options: [{ label: "Rust" }, { label: "Node" }],
    },
  ];
  const pending = hub.ask("call-1", questions);
  const other = hub.ask("call-2", questions);
  hub.cancel("call-1");
  assertEquals(hub.pendingQuestions(), [{ toolCallId: "call-2", questions }]);
  await assertRejects(() => pending);
  assertEquals(events.at(-1)?.type, "question_end");
  hub.answer("call-2", [{ id: "q1", values: ["Node"] }]);
  await other;
});

test("ask with multiple questions resolves with all answers", async () => {
  const { hub } = makeHub();
  const tool = createAskTool(hub);
  const promise = tool.execute(
    TOOL_CALL_ID,
    {
      questions: [
        {
          id: "lang",
          question: "Language?",
          options: [{ label: "Rust" }, { label: "Node" }],
        },
        {
          id: "scale",
          question: "Scale?",
          multi: true,
          options: [
            { label: "Small" },
            { label: "Medium" },
            {
              label: "Large",
            },
          ],
          recommended: 1,
        },
      ],
    },
    undefined,
  );
  hub.answer(TOOL_CALL_ID, [
    { id: "lang", values: ["Rust"] },
    { id: "scale", values: ["Medium", "Large"] },
  ]);
  const result = await promise;
  assertEquals(
    toolText(result),
    "Answers from the user:\n- Language?: Rust\n- Scale?: Medium, Large",
  );
});

test("answer rejects for an unknown tool call id", () => {
  const { hub } = makeHub();
  assertThrowsCoreError(
    () => hub.answer("call-unknown", [{ id: "q1", values: ["Rust"] }]),
    "No pending question for tool call: call-unknown",
    "not_found",
  );
});

test("answer rejects for unknown question ids", async () => {
  const { hub, events } = makeHub();
  const tool = createAskTool(hub);
  const promise = tool.execute(
    TOOL_CALL_ID,
    {
      questions: [
        {
          id: "q1",
          question: "Which language?",
          options: [{ label: "Rust" }, { label: "Node" }],
        },
      ],
    },
    undefined,
  );
  assertThrowsCoreError(
    () => hub.answer(TOOL_CALL_ID, [{ id: "q2", values: ["Rust"] }]),
    "Unknown question id: q2",
    "invalid",
  );
  // A rejected validation must not consume the pending ask, and must not
  // tell clients the card closed.
  assertEquals(
    events.map((event) => event.type),
    ["question"],
  );
  hub.answer(TOOL_CALL_ID, [{ id: "q1", values: ["Rust"] }]);
  await promise;
});

test("answer accepts free-text values outside the options", async () => {
  const { hub } = makeHub();
  const tool = createAskTool(hub);
  const promise = tool.execute(
    TOOL_CALL_ID,
    {
      questions: [
        {
          id: "q1",
          question: "Which language?",
          options: [{ label: "Rust" }, { label: "Node" }],
        },
      ],
    },
    undefined,
  );
  hub.answer(TOOL_CALL_ID, [{ id: "q1", values: ["Python"] }]);
  const result = await promise;
  assertEquals(
    toolText(result),
    "Answers from the user:\n- Which language?: Python",
  );
  assertEquals(result.details, { answers: [{ id: "q1", values: ["Python"] }] });
});

test("answer rejects empty values", async () => {
  const { hub } = makeHub();
  const tool = createAskTool(hub);
  const promise = tool.execute(
    TOOL_CALL_ID,
    {
      questions: [
        {
          id: "q1",
          question: "Which language?",
          options: [{ label: "Rust" }, { label: "Node" }],
        },
      ],
    },
    undefined,
  );
  assertThrowsCoreError(
    () => hub.answer(TOOL_CALL_ID, [{ id: "q1", values: ["   "] }]),
    'Question "q1" has an empty answer',
    "invalid",
  );
  // A rejected validation must not consume the pending ask.
  hub.answer(TOOL_CALL_ID, [{ id: "q1", values: ["Rust"] }]);
  await promise;
});

test("answer requires a value for every question", async () => {
  const { hub } = makeHub();
  const tool = createAskTool(hub);
  const promise = tool.execute(
    TOOL_CALL_ID,
    {
      questions: [
        {
          id: "q1",
          question: "One?",
          options: [{ label: "A" }, { label: "B" }],
        },
        {
          id: "q2",
          question: "Two?",
          options: [{ label: "C" }, { label: "D" }],
        },
      ],
    },
    undefined,
  );
  assertThrowsCoreError(
    () => hub.answer(TOOL_CALL_ID, [{ id: "q1", values: ["A"] }]),
    "answers must cover every question",
    "invalid",
  );
  hub.answer(TOOL_CALL_ID, [
    { id: "q1", values: ["A"] },
    { id: "q2", values: ["C"] },
  ]);
  await promise;
});

test("rejectAll rejects a pending ask (run teardown)", async () => {
  const { hub } = makeHub();
  const tool = createAskTool(hub);
  const promise = tool.execute(
    TOOL_CALL_ID,
    {
      questions: [
        {
          id: "q1",
          question: "Which language?",
          options: [{ label: "Rust" }, { label: "Node" }],
        },
      ],
    },
    undefined,
  );
  hub.rejectAll();
  await assertRejects(
    () => promise,
    Error,
    `Question cancelled: ${TOOL_CALL_ID}`,
  );
  // Rejected asks are gone: a later answer must not resurrect them.
  assertThrowsCoreError(
    () => hub.answer(TOOL_CALL_ID, [{ id: "q1", values: ["Rust"] }]),
    "No pending question for tool call: call-1",
    "not_found",
  );
});

test("ask rejects duplicate question ids", async () => {
  const { hub } = makeHub();
  const tool = createAskTool(hub);
  await assertRejects(
    () =>
      tool.execute(
        TOOL_CALL_ID,
        {
          questions: [
            { id: "q1", question: "One?", options: [{ label: "A" }] },
            { id: "q1", question: "Two?", options: [{ label: "B" }] },
          ],
        },
        undefined,
      ),
    Error,
    "Duplicate question id: q1",
  );
});

test("ask rejects a non-string id or option label", async () => {
  // The schema tells the provider `id` is a string; models still send
  // numbers. Such a question used to reach the panel and travel back on the
  // answer, where the route's own type check rejected the whole answer with
  // "each answer must have an `id` (string)…" — a message about the wire
  // shape shown to someone who only clicked a checkbox. The mismatch is
  // caught at the tool instead, while it can name the field.
  const { hub } = makeHub();
  const tool = createAskTool(hub);
  const numericId = {
    questions: [
      {
        id: 1,
        question: "Pick",
        multi: true,
        options: [{ label: "A" }, { label: "B" }],
      },
    ],
  } as never;
  await assertRejects(
    () => tool.execute(TOOL_CALL_ID, numericId, undefined),
    Error,
    "questions[0].id must be a string (got number)",
  );
  const numericLabel = {
    questions: [
      {
        id: "q1",
        question: "Pick",
        options: [{ label: 1 }, { label: 2 }],
      },
    ],
  } as never;
  await assertRejects(
    () => tool.execute(TOOL_CALL_ID, numericLabel, undefined),
    Error,
    "questions[0].options[0].label must be a string (got number)",
  );
  // Nothing reached the UI, so no panel is left showing a question that
  // cannot be answered.
  assertEquals(hub.pendingQuestions(), []);
});

test("ask rejects empty options and out-of-range recommended", async () => {
  const { hub } = makeHub();
  const tool = createAskTool(hub);
  await assertRejects(
    () =>
      tool.execute(
        TOOL_CALL_ID,
        { questions: [{ id: "q1", question: "One?", options: [] }] },
        undefined,
      ),
    Error,
    'Question "q1" has no options',
  );
  await assertRejects(
    () =>
      tool.execute(
        TOOL_CALL_ID,
        {
          questions: [
            {
              id: "q1",
              question: "One?",
              options: [{ label: "A" }],
              recommended: 3,
            },
          ],
        },
        undefined,
      ),
    Error,
    "recommended index 3 is out of range",
  );
});

/** Assert that `fn` throws the core's validation error with the expected
 * message and kind (the AskHub throws CoreError, classified for HTTP). */
function assertThrowsCoreError(
  fn: () => void,
  message: string,
  kind: string,
): void {
  try {
    fn();
    assert(false, `expected an error: ${message}`);
  } catch (error) {
    assertEquals(
      error instanceof Error ? error.message : String(error),
      message,
    );
    assertEquals((error as { kind?: string }).kind, kind);
  }
}
