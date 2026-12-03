/**
 * Whether stella mode can run on this machine.
 *
 * stella mode's promise is a machine the agent works inside, and there is no
 * version of that promise without podman. Rather than degrade into "a chat
 * with no VM" — an agent that silently loses its tools and tells the user it
 * cannot do the work — the mode is not offered at all, with the reason shown
 * where the mode would be picked. The caller (the mode-selection screen) has
 * no fallback path to take: it renders the reason.
 */
import type { StellaAvailability } from "../shared/wire.ts";
import type { VmHostState, VmState } from "./container.ts";

// Importers of the verdict's type reach it through this module (the one that
// decides it) and through `@lumisca/core/shared` (the web bundle); both name
// the definition in shared/wire.ts.
export type { StellaAvailability };

/** Turn a host's or a machine's status into the availability verdict. Only
 * the prerequisites are judged here — whether the image has been built yet is
 * not a reason to hide the mode: starting a machine builds it. */
export function stellaAvailability(status: {
  state: VmState | VmHostState;
  reason: string;
}): StellaAvailability {
  switch (status.state) {
    case "podman_missing":
      return {
        available: false,
        code: "podman_missing",
        detail: status.reason,
      };
    case "machine_missing":
      return {
        available: false,
        code: "machine_missing",
        detail: status.reason,
      };
    case "machine_stopped":
      return {
        available: false,
        code: "machine_stopped",
        detail: status.reason,
      };
    case "machine_low_memory":
      return {
        available: false,
        code: "machine_low_memory",
        detail: status.reason,
      };
    case "podman_unusable":
      // podman answers, so the old check said "available" and the machine
      // was offered — then failed minutes into an image build with a message
      // about kernel files that says nothing to the person reading it. The
      // host cannot run a container at all, and no setting changes that.
      return {
        available: false,
        code: "podman_unusable",
        detail: status.reason,
      };
    case "image_missing":
    case "image_stale":
    case "container_missing":
    case "stopped":
    case "running":
    case "ready":
      return { available: true };
  }
}
