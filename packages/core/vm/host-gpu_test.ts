import { test } from "bun:test";
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir as osTmpdir } from "node:os";
import { join } from "node:path";
import { assertEquals } from "@std/assert";
import { hostGpuDevice } from "./host-gpu.ts";

/**
 * What this host may hand to a machine as its GPU.
 *
 * The directory is a parameter so the cases that decide the answer — a render
 * node, a bare display connector, a node this user cannot open — are stated
 * as files instead of depending on the machine running the test.
 */

function withDir(fill: (dir: string) => void): {
  dir: string;
  done: () => void;
} {
  const dir = mkdtempSync(join(osTmpdir(), "lumisca-gpu-"));
  fill(dir);
  return { dir, done: () => rmSync(dir, { recursive: true, force: true }) };
}

test("a render node this user can open is the machine's GPU", () => {
  const { dir, done } = withDir((root) => {
    writeFileSync(join(root, "card0"), "");
    writeFileSync(join(root, "renderD128"), "");
    chmodSync(join(root, "renderD128"), 0o666);
  });
  try {
    assertEquals(hostGpuDevice(dir), join(dir, "renderD128"));
  } finally {
    done();
  }
});

test("a host with only a display connector has no GPU to pass", () => {
  // The ordinary case for a virtual machine: bochs, vkms and a virtio display
  // without virgl expose card0 and no render node.
  const { dir, done } = withDir((root) => {
    writeFileSync(join(root, "card0"), "");
  });
  try {
    assertEquals(hostGpuDevice(dir), null);
  } finally {
    done();
  }
});

test("a render node this user cannot open is not offered", () => {
  // Passing it would give the machine a device it fails to open, which reads
  // to the agent as a broken GPU rather than as a machine without one.
  const { dir, done } = withDir((root) => {
    writeFileSync(join(root, "renderD128"), "");
    chmodSync(join(root, "renderD128"), 0o000);
  });
  try {
    // Root opens everything, so the case can only be stated as a non-root
    // user.
    if (process.getuid?.() === 0) return;
    assertEquals(hostGpuDevice(dir), null);
  } finally {
    done();
  }
});

test("a missing device directory is a host without a GPU", () => {
  const { dir, done } = withDir(() => {});
  try {
    assertEquals(hostGpuDevice(join(dir, "absent")), null);
  } finally {
    done();
  }
});

test("the lowest numbered render node is chosen", () => {
  const { dir, done } = withDir((root) => {
    mkdirSync(join(root, "by-path"));
    for (const node of ["renderD129", "renderD128"]) {
      writeFileSync(join(root, node), "");
      chmodSync(join(root, node), 0o666);
    }
  });
  try {
    assertEquals(hostGpuDevice(dir), join(dir, "renderD128"));
  } finally {
    done();
  }
});
