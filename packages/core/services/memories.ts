/**
 * The memory store's maintenance: the once-a-day consolidation pass.
 *
 * The pass is deterministic and needs no machine and no model: it merges
 * duplicate rows, lets unused memories go dormant and tombstones the ones
 * that stayed dormant. It runs at a fixed local hour (03:00 by default) so
 * the work happens once a day without asking the user for a routine.
 */
import { errorMessage } from "../errors.ts";
import { createLogger } from "../log.ts";
import type {
  AgentMemoryRepo,
  MemoryConsolidation,
} from "../memory/agent-memories.ts";

const log = createLogger("memory");

/** Local hour of the daily pass. */
export const MEMORY_UPKEEP_HOUR = 3;

/** The epoch ms of the next daily pass at `hour` local time, strictly after
 * `now`. */
export function nextMemoryUpkeepAt(
  now: Date,
  hour = MEMORY_UPKEEP_HOUR,
): number {
  const next = new Date(
    now.getFullYear(),
    now.getMonth(),
    now.getDate(),
    hour,
    0,
    0,
    0,
  );
  if (next.getTime() <= now.getTime()) {
    next.setDate(next.getDate() + 1);
  }
  return next.getTime();
}

export interface MemoryServiceDeps {
  repo: AgentMemoryRepo;
  /** Clock override (tests). */
  now?: () => Date;
  /** Local hour of the daily pass (tests). */
  hour?: number;
}

export class MemoryService {
  readonly #deps: MemoryServiceDeps;
  #timer: ReturnType<typeof setTimeout> | null = null;

  constructor(deps: MemoryServiceDeps) {
    this.#deps = deps;
  }

  /** The store, for callers that read or write memories directly. */
  getRepo(): AgentMemoryRepo {
    return this.#deps.repo;
  }

  /** Consolidate every agent's memories now and return the counts. */
  runUpkeep(): MemoryConsolidation & { agents: number } {
    const now = this.#deps.now?.() ?? new Date();
    return this.#deps.repo.consolidateAll(now.getTime());
  }

  /** Start the daily pass. Safe to call once; ignored while started. */
  start(): void {
    if (this.#timer !== null) return;
    const schedule = (): void => {
      const now = this.#deps.now?.() ?? new Date();
      const delay = Math.max(
        0,
        nextMemoryUpkeepAt(now, this.#deps.hour) - now.getTime(),
      );
      this.#timer = setTimeout(() => {
        this.#timer = null;
        try {
          this.runUpkeep();
        } catch (error) {
          log.warn(`the daily memory pass failed: ${errorMessage(error)}`);
        } finally {
          schedule();
        }
      }, delay);
      const timer = this.#timer as { unref?: () => void };
      timer.unref?.();
    };
    schedule();
  }

  /** Stop the daily pass. */
  close(): void {
    if (this.#timer !== null) {
      clearTimeout(this.#timer);
      this.#timer = null;
    }
  }
}
