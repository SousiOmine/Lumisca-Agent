import { CoreError } from "../errors.ts";
import type { PendingShareRequest, ShareRequestHub } from "../share/request.ts";
import type { AskAnswer } from "../shared/mod.ts";
import type { AskHub, PendingQuestion } from "../tools/ask.ts";
import type { EnvRequestHub, PendingEnvRequest } from "../vm/env-request.ts";
import type { HandoverHub, PendingHandover } from "../vm/handover.ts";

/**
 * The ways a run stops and waits for a person: the `ask` tool's questions,
 * the screen hand-over, the environment variable the user has to fill in, and
 * the folder they are asked to lend.
 *
 * All of them live as long as the session's agent and are rejected or
 * cancelled when the run ends (a question nobody can answer any more, a
 * hand-over nobody can take, a dialog with no run behind it). Grouping them
 * here keeps that teardown rule in one place: the event handler calls
 * {@link endRun} once instead of remembering four hubs.
 */
export class InterruptionHub {
  constructor(
    private readonly ask: AskHub,
    private readonly handover: HandoverHub | null,
    private readonly envRequest: EnvRequestHub | null = null,
    private readonly shareRequest: ShareRequestHub | null = null,
  ) {}

  /** The user answered a question (the answer resolves the blocked tool). */
  answerQuestion(toolCallId: string, answers: AskAnswer[]): void {
    this.ask.answer(toolCallId, answers);
  }

  /** The questions the run is blocked on (the resync snapshot). */
  pendingQuestions(): PendingQuestion[] {
    return this.ask.pendingQuestions();
  }

  /** The pending hand-over (the resync snapshot), or null. */
  pendingHandover(): PendingHandover | null {
    return this.handover?.pendingHandover() ?? null;
  }

  /** The environment variable the run is waiting for (the resync
   * snapshot), or null. */
  pendingEnvRequest(): PendingEnvRequest | null {
    return this.envRequest?.pendingEnvRequest() ?? null;
  }

  /** The folder the run is waiting on (the resync snapshot), or null. */
  pendingShareRequest(): PendingShareRequest | null {
    return this.shareRequest?.pendingShareRequest() ?? null;
  }

  /** The user finished at the screen: let the blocked run continue. */
  finishHandover(note: string, toolCallId?: string): void {
    if (this.handover === null) {
      throw new CoreError(
        "This session has no screen hand-over",
        "unavailable",
      );
    }
    this.handover.finish(note, toolCallId);
  }

  /** The run ended (normally or aborted): nothing can answer the pending
   * questions, and a wait for a person has nothing left to wait for. */
  endRun(): void {
    // An ACP permission card belongs to an ACP turn that outlives this
    // run: ending the run must not answer it with a silent deny.
    this.ask.rejectAll((toolCallId) => toolCallId.startsWith("acp:"));
    this.handover?.cancelAll();
    this.envRequest?.cancelAll();
    this.shareRequest?.cancelAll();
  }
}
