/**
 * The host's GPU, as far as a machine can use it.
 *
 * A machine is a container with nothing of the host mounted, so the only way
 * a graphics device reaches it is `--device` at creation. This module
 * answers which device, if any, this host may hand over.
 *
 * The answer is a RENDER node (`/dev/dri/renderD*`) the host user can open.
 * The bare `card0` is a display connector, not a device that creates
 * contexts: the hosts this application runs on often have one with no 3D
 * engine at all (bochs, vkms, a virtio display without virgl), and passing it
 * would leave the machine believing it has a GPU while every context request
 * fails. Readable and writable, because the container's processes run as this
 * host user (`--userns keep-id`, see contract.ts): a node the user cannot
 * open is one the machine could not open either.
 */

import { accessSync, constants, readdirSync } from "node:fs";
import { join } from "node:path";

/** Where DRM devices live on the host. */
export const VM_HOST_DRM_DIR = "/dev/dri";

/** A render node's name: `renderD128`, `renderD129`, ... */
const RENDER_NODE = /^renderD(\d+)$/;

/**
 * The render node this host can offer a machine, or null when there is none.
 *
 * `root` is the device directory, so a test states a host without one.
 */
export function hostGpuDevice(root: string = VM_HOST_DRM_DIR): string | null {
  let entries: string[];
  try {
    entries = readdirSync(root);
  } catch {
    return null;
  }
  const number = (entry: string) => Number(RENDER_NODE.exec(entry)?.[1] ?? 0);
  const nodes = entries
    .filter((entry) => RENDER_NODE.test(entry))
    .sort((a, b) => number(a) - number(b));
  for (const node of nodes) {
    const path = join(root, node);
    try {
      accessSync(path, constants.R_OK | constants.W_OK);
      return path;
    } catch {
      // Another user's device. The next one may be this user's.
    }
  }
  return null;
}
