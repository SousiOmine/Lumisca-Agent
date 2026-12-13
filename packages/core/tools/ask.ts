import type { ClientEvent } from "../domain/event.ts";
import { CoreError } from "../errors.ts";
import {
  array,
  boolean,
  integer,
  object,
  optional,
  string,
  type Tool,
  type ToolResult,
} from "../ports/tool.ts";
import { requireStringValue } from "../ports/validate.ts";
import {
  type AskAnswer,
  type AskQuestion,
  type AskTurn,
  TOOL_ASK,
} from "../shared/mod.ts";

/** A pending ask: the questions shown to the user, with the resolvers that
 * the answer (or the session teardown) settles. */
interface PendingAsk {
  questions: AskQuestion[];
  resolve: (answers: AskAnswer[]) => void;
  reject: (error: Error) => void;
}

/** One ask still waiting for the user's answers, as the resync snapshot
 * carries it. A `question` event is never replayed, so a client that
 * (re)connects while a run is blocked on an ask has no other way to learn
 * about it. */
export type PendingQuestion = AskTurn;

/**
 * Owns the questions the agent asked (via the ask tool) in one session.
 * Each ask blocks the agent loop until the user answers: the tool registers
 * here and awaits the returned promise; answerQuestion() resolves it with
 * the user's answers (arriving via the HTTP layer), and the tool then hands
 * them back to the agent as its result.
 *
 * The lifecycle is bound to the session agent: the agent rejects every
 * pending ask when its run ends or the session closes (abort, rewind,
 * close), so no ask can hang past the run that asked it.
 */
export class AskHub {
  private readonly pending = new Map<string, PendingAsk>();

  constructor(
    private readonly sessionId: string,
    private readonly emit: (event: ClientEvent) => void,
  ) {}

  /** Register questions for one tool call and wait for the user's answers.
   * The questions are announced to clients via a `question` event. The
   * returned promise resolves with the answers, or rejects when the run is
   * torn down first (abort / rewind / close). */
  ask(toolCallId: string, questions: AskQuestion[]): Promise<AskAnswer[]> {
    if (this.pending.has(toolCallId)) {
      return Promise.reject(
        new CoreError(`Question already pending: ${toolCallId}`, "conflict"),
      );
    }
    this.emit({
      type: "question",
      sessionId: this.sessionId,
      toolCallId,
      questions,
    });
    return new Promise<AskAnswer[]>((resolve, reject) => {
      this.pending.set(toolCallId, { questions, resolve, reject });
    });
  }

  /** The asks still waiting for an answer, oldest first. The resync
   * snapshot carries them so a client that (re)connects while the run is
   * blocked on a question can still answer it. */
  pendingQuestions(): PendingQuestion[] {
    return [...this.pending].map(([toolCallId, ask]) => ({
      toolCallId,
      questions: ask.questions,
    }));
  }

  /** Resolve a pending ask with the user's answers. Throws when the ask is
   * gone (already answered, or the run was torn down). The answers are
   * validated against the pending questions (ids and non-empty values);
   * values may be option labels or free-text input, since the UI always
   * offers a free-text field alongside the options. A malformed client
   * request surfaces as a 400 instead of reaching the agent. */
  answer(toolCallId: string, answers: AskAnswer[]): void {
    const pending = this.pending.get(toolCallId);
    if (!pending) {
      throw new CoreError(
        `No pending question for tool call: ${toolCallId}`,
        "not_found",
      );
    }
    const byId = new Map(pending.questions.map((q) => [q.id, q]));
    if (answers.length !== pending.questions.length) {
      throw new CoreError("answers must cover every question", "invalid");
    }
    for (const answer of answers) {
      const question = byId.get(answer.id);
      if (!question) {
        throw new CoreError(`Unknown question id: ${answer.id}`, "invalid");
      }
      if (!Array.isArray(answer.values) || answer.values.length === 0) {
        throw new CoreError(`Question "${answer.id}" has no answer`, "invalid");
      }
      for (const value of answer.values) {
        if (typeof value !== "string" || value.trim().length === 0) {
          throw new CoreError(
            `Question "${answer.id}" has an empty answer`,
            "invalid",
          );
        }
      }
    }
    this.pending.delete(toolCallId);
    pending.resolve(answers);
    // The answer settles the card, not the tool call: a nested ask (called
    // from an `execute` program) never gets a `tool_end`, so a client that
    // waited for one would keep showing the questions for the rest of the run.
    this.emit({ type: "question_end", sessionId: this.sessionId, toolCallId });
  }

  /** Withdraw one pending ask: the card disappears and the waiting tool
   * fails. Used when the producer's own timeout wins (an ACP permission
   * request), so the question does not outlive the thing it approves. */
  cancel(toolCallId: string): void {
    const pending = this.pending.get(toolCallId);
    if (pending === undefined) return;
    this.pending.delete(toolCallId);
    pending.reject(
      new CoreError(`Question cancelled: ${toolCallId}`, "unavailable"),
    );
    this.emit({ type: "question_end", sessionId: this.sessionId, toolCallId });
  }

  /** Reject every pending ask. Called when the run ends or the session
   * closes, so a torn-down run cannot leave an ask hanging. */
  rejectAll(keep?: (toolCallId: string) => boolean): void {
    for (const [toolCallId, pending] of this.pending) {
      if (keep?.(toolCallId) === true) continue;
      this.pending.delete(toolCallId);
      pending.reject(
        new CoreError(`Question cancelled: ${toolCallId}`, "unavailable"),
      );
    }
  }
}

const askSchema = object({
  questions: array(
    object({
      id: string(
        "A unique identifier for this question (returned with the answer)",
      ),
      question: string("The question text shown to the user"),
      header: optional(string("A short heading shown above the question")),
      options: array(
        object({
          label: string("The option label shown to the user"),
          description: optional(
            string(
              "An optional explanation of the option, shown under the label",
            ),
          ),
        }),
        "The choices the user can pick from (at least one)",
      ),
      multi: optional(
        boolean("Allow selecting several options (default: single choice)"),
      ),
      recommended: optional(
        integer("Index of the option to preselect when the question appears"),
      ),
    }),
    "The questions to ask the user (at least one)",
  ),
});

/** Build the tool that lets the agent ask the user a question. The user
 * answers in the UI (a panel above the composer): predefined options plus
 * a free-text field that is always available, so the agent must not add
 * its own "Other / free input" option. The selected option labels and/or
 * the free-text input are returned as the tool result, so the agent can
 * continue from the answer. The tool blocks the run until the user answers
 * (or the run is aborted). */
export function createAskTool(hub: AskHub): Tool<typeof askSchema> {
  return {
    name: TOOL_ASK,
    label: "Ask",
    description:
      "Ask the user questions and block until they answer. Each question " +
      "offers options (`multi: true` for several, `recommended` to " +
      'preselect) plus a free-text field, so do not add an "Other" option.',
    parameters: askSchema,
    execute: async (toolCallId, params, _signal): Promise<ToolResult> => {
      const questions = params.questions;
      if (questions.length === 0) {
        throw new CoreError("ask requires at least one question", "invalid");
      }
      const ids = new Set<string>();
      for (const [index, q] of questions.entries()) {
        // A model routinely sends a number where the schema says string
        // (`"id": 1`). The value is echoed back by the answer route's own
        // type check, where the whole answer would be rejected — so the
        // mismatch is caught here, while it can still name the field.
        const where = `questions[${index}]`;
        requireStringValue(q.id, `${where}.id`);
        requireStringValue(q.question, `${where}.question`);
        for (const [optionIndex, option] of q.options.entries()) {
          requireStringValue(
            option.label,
            `${where}.options[${optionIndex}].label`,
          );
        }
        if (ids.has(q.id)) {
          throw new CoreError(`Duplicate question id: ${q.id}`, "invalid");
        }
        ids.add(q.id);
        if (q.options.length === 0) {
          throw new CoreError(`Question "${q.id}" has no options`, "invalid");
        }
        if (
          q.recommended !== undefined &&
          (q.recommended < 0 || q.recommended >= q.options.length)
        ) {
          throw new CoreError(
            `Question "${q.id}": recommended index ${q.recommended} is out of range`,
            "invalid",
          );
        }
      }
      const answers = await hub.ask(toolCallId, questions);
      const lines = answers.map((answer) => {
        const question = questions.find((q) => q.id === answer.id);
        const text = question?.question ?? answer.id;
        return `- ${text}: ${answer.values.join(", ")}`;
      });
      return {
        content: [
          {
            type: "text",
            text: `Answers from the user:\n${lines.join("\n")}`,
          },
        ],
        details: { answers },
      };
    },
  };
}
