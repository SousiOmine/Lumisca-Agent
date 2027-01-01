import { test } from "bun:test";
import * as fsSync from "node:fs";
import { tmpdir as osTmpdir } from "node:os";
import { join as pathJoin } from "node:path";
import { forTestingCore } from "@lumisca/core";
import { assert, assertEquals, assertRejects, assertThrows } from "@std/assert";
import { NO_RESPONSE } from "./agent/silent-reply.ts";
import {
  type FauxOptions,
  type FauxProvider,
  fauxAssistantMessage,
  fauxProvider,
  fauxText,
  fauxToolCall,
} from "./ai/faux.ts";
import { PRUNED_MARKER } from "./ai/pruned.ts";
import type { StreamFn } from "./ai/transport.ts";
import type { LumiscaCore } from "./core.ts";
import { LumiscaDb } from "./db/mod.ts";
import type { ClientEvent } from "./domain/event.ts";
import type { AgentMessage } from "./domain/message.ts";
import type { StellaEntry } from "./domain/stella-conversation.ts";
import { CoreError } from "./errors.ts";
import { createAgentRepo } from "./session/agents.ts";
import { SessionAttachmentStore } from "./session/attachments.ts";
import { createMessageRepo } from "./session/messages.ts";
import type { WindowPage } from "./session/transcript-window.ts";
import { MAX_AGENT_IDENTITY_CHARS } from "./shared/agent-limits.ts";
import {
  DEFAULT_MODEL_KEY,
  STELLA_KEEP_FULL_LOG_KEY,
} from "./shared/settings-keys.ts";
import { DEFAULT_AGENT_NAME } from "./stella/agents.ts";
import { STELLA_ONBOARDING_PROMPT } from "./stella/onboarding.ts";
import {
  fakeStellaHost,
  MINI_PNG,
  promptSession,
  withTempDir,
} from "./test-utils.ts";
import { BackgroundProcessManager } from "./tools/background.ts";
import { createHistorySearchTool } from "./tools/history.ts";
import { TaskHub } from "./tools/task-hub.ts";
import { TodoHub } from "./tools/todo.ts";
import { createStellaTools, hostBackends } from "./tools/toolsets.ts";
import { AGENT_MEMORY_FILE, vmMemoryPath } from "./vm/agent-memory.ts";
import type { VmHost, VmStatus } from "./vm/container.ts";
import { vmAgentDir } from "./vm/contract.ts";
import type { VmScreen } from "./vm/screen.ts";
import { createVmTools } from "./vm/tools.ts";

/**
 * stella mode at the core level: the mode switch, the single conversation and
 * what the session lists do with it.
 *
 * The machine is a stub here (every `podman` call is decided by the test), so
 * these cover the decisions the core makes — when stella is offered, what the
 * conversation is called, and that it never appears as a session — rather than
 * the container itself (vm/container_test.ts).
 */

/** A core with a machine and a configured provider (a new session needs one
 * to resolve a default model). */
async function stellaCore(status: VmStatus): Promise<LumiscaCore> {
  const faux = fauxProvider();
  // A scripted exec seam: the machine is a stub, so no `podman` is spawned
  // (creating an agent now prepares its folder, which would otherwise be a
  // real process per test).
  const core = forTestingCore([faux.provider], () => ({}), recordingRunner());
  core.models.models.setProvider(faux.provider);
  await core.services.models.setProviderApiKey(faux.provider.id, "faux-key");
  core.services.stellaMachines.setStellaVm(fakeVmHost(status));
  return core;
}

/** A host whose machines are scripted (see fakeStellaHost). */
function fakeVmHost(status: VmStatus): VmHost {
  return fakeStellaHost({ status, vncPort: status.vncPort });
}

const RUNNING: VmStatus = { state: "running", vncPort: 49153, reason: "" };
const NO_PODMAN: VmStatus = {
  state: "podman_missing",
  vncPort: null,
  reason: "podman: command not found",
};

/** An exec seam that records every command and answers success, for the tests
 * that ask what crossed into the machine. */
function recordingRunner() {
  const calls: string[][] = [];
  return {
    calls,
    run: (command: readonly string[]) => {
      calls.push([...command]);
      return Promise.resolve({
        exitCode: 0,
        stdout: "",
        stderr: "",
        truncated: false,
        timedOut: false,
      });
    },
    runBytes: () =>
      Promise.resolve({
        exitCode: 0,
        stdout: new Uint8Array(),
        stderr: "",
        truncated: false,
        timedOut: false,
      }),
  };
}

test("stella availability: no machine attached reports its own reason", async () => {
  const core = forTestingCore([fauxProvider().provider]);
  try {
    const availability =
      await core.services.stellaMachines.getStellaAvailability();
    assertEquals(availability.available, false);
    if (!availability.available) {
      assertEquals(availability.code, "vm_not_set_up");
    }
    await assertRejects(
      () => core.internals.getOrCreateStellaSession(),
      CoreError,
    );
  } finally {
    void core.close();
  }
});

test("stella availability: a stopped machine is still usable", async () => {
  // This is the point of starting on demand: podman missing is fatal, a
  // stopped container is not (the first message starts it).
  const core = await stellaCore({
    state: "stopped",
    vncPort: null,
    reason: "",
  });
  try {
    assertEquals(await core.services.stellaMachines.getStellaAvailability(), {
      available: true,
    });
  } finally {
    await core.close();
  }
});

test("stella availability: podman missing is not", async () => {
  const core = await stellaCore(NO_PODMAN);
  try {
    const availability =
      await core.services.stellaMachines.getStellaAvailability();
    assertEquals(availability.available, false);
    if (!availability.available) {
      assertEquals(availability.code, "podman_missing");
      assert(availability.detail.includes("podman"), availability.detail);
    }
  } finally {
    await core.close();
  }
});

test("stella machine start: the service reaches the attached host", async () => {
  const core = forTestingCore([fauxProvider().provider]);
  const host = fakeStellaHost({ status: RUNNING });
  core.services.stellaMachines.setStellaVm(host);
  try {
    await core.services.stellaMachines.startStellaMachine();
    assertEquals(host.machineStarts, 1);
  } finally {
    await core.close();
  }
});

test("stella machine start: no host is an 'unavailable' error", async () => {
  const core = forTestingCore([fauxProvider().provider]);
  try {
    const error = await assertRejects(
      () => core.services.stellaMachines.startStellaMachine(),
      CoreError,
      "not set up",
    );
    assertEquals(error.kind, "unavailable");
  } finally {
    void core.close();
  }
});

test("stella agents: the starter agent exists once and is the default", async () => {
  const core = await stellaCore(RUNNING);
  try {
    assertEquals(core.services.stellaAgents.listStellaAgents(), []);
    const starter = await core.services.stellaAgents.ensureStellaAgent();
    // A name and a role: the agent's prompt is built from them, so neither
    // may be blank.
    assert(starter.name.length > 0, starter.name);
    assert(starter.role.length > 0, starter.role);
    // A second call returns the same row (the list is the check).
    assertEquals(
      (await core.services.stellaAgents.ensureStellaAgent()).id,
      starter.id,
    );
    assertEquals(
      core.services.stellaAgents.listStellaAgents().map((a) => a.id),
      [starter.id],
    );
  } finally {
    await core.close();
  }
});

test("stella agents: the starter agent starts with the app's icon", async () => {
  const core = await stellaCore(RUNNING);
  try {
    core.services.stellaAgents.setStarterAgentIcon(async () => MINI_PNG);
    const starter = await core.services.stellaAgents.ensureStellaAgent();
    // The row names a file the store generated; the store is what proves the
    // bytes are an icon, so ask it for the content type the route will serve.
    assert(starter.icon.endsWith(".png"), starter.icon);
    const icon = await core.services.stellaAgents.resolveStellaAgentIcon(
      starter.id,
      starter.icon,
    );
    assertEquals(icon?.mimeType, "image/png");
  } finally {
    await core.close();
  }
});

test("stella agents: a user's own agent is never replaced by the starter", async () => {
  const core = await stellaCore(RUNNING);
  try {
    const mine = await core.services.stellaAgents.createStellaAgent({
      name: "Mine",
      role: "My work.",
    });
    assertEquals(
      (await core.services.stellaAgents.ensureStellaAgent()).id,
      mine.id,
    );
    assertEquals(core.services.stellaAgents.listStellaAgents().length, 1);
  } finally {
    await core.close();
  }
});

test("stella agents: every change to the rows is announced", async () => {
  // The sidebar's stream is told when the list itself changed, because
  // nothing in a conversation says that an agent was renamed or deleted. The
  // event carries no list: the stream reads it, so a frame says what the rows
  // are at the moment it is built.
  const core = await stellaCore(RUNNING);
  const events: ClientEvent[] = [];
  const unsubscribe = core.subscribe((event) => events.push(event));
  try {
    const agent = await core.services.stellaAgents.createStellaAgent({
      name: "Announced",
      role: "r",
    });
    await core.services.stellaAgents.updateStellaAgent(agent.id, {
      name: "Renamed",
    });
    await core.services.stellaAgents.deleteStellaAgent(agent.id);
    assertEquals(
      events.filter((event) => event.type === "stella_agents_changed").length,
      3,
    );
  } finally {
    unsubscribe();
    await core.close();
  }
});

test("stella agents: creating one prepares its folder and memory file", async () => {
  // The file the system prompt names is made as the agent is CREATED, not at
  // its first message: an agent that has never spoken still has one.
  const faux = fauxProvider();
  const runner = recordingRunner();
  const core = forTestingCore([faux.provider], () => ({}), runner);
  core.models.models.setProvider(faux.provider);
  await core.services.models.setProviderApiKey(faux.provider.id, "faux-key");
  core.services.stellaMachines.setStellaVm(fakeVmHost(RUNNING));
  try {
    const agent = await core.services.stellaAgents.createStellaAgent({
      name: "Keeper",
      role: "r",
    });
    const memory = runner.calls.filter((command) =>
      command.includes(vmMemoryPath(agent.id)),
    );
    assert(memory.length >= 1, JSON.stringify(runner.calls));
    const [call] = memory;
    assert(call !== undefined);
    // The folder travels as the same command's argument: one round trip, and
    // bash has somewhere to start before the agent's first message.
    assert(call.includes(vmAgentDir(agent.id)), JSON.stringify(call));
    assert(
      call.some((arg) => arg.endsWith(`/${AGENT_MEMORY_FILE}`)),
      JSON.stringify(call),
    );
  } finally {
    await core.close();
  }
});

test("stella agents: a stopped machine prepares the folder at the first open", async () => {
  // Creating an agent does not start the machine — that is the first
  // conversation's job — so nothing is attempted here and the open path makes
  // the folder (and MEMORY.md) later.
  const faux = fauxProvider();
  const runner = recordingRunner();
  const core = forTestingCore([faux.provider], () => ({}), runner);
  core.models.models.setProvider(faux.provider);
  await core.services.models.setProviderApiKey(faux.provider.id, "faux-key");
  core.services.stellaMachines.setStellaVm(
    fakeVmHost({ state: "stopped", vncPort: null, reason: "" }),
  );
  try {
    await core.services.stellaAgents.createStellaAgent({
      name: "Later",
      role: "r",
    });
    assertEquals(runner.calls, []);
  } finally {
    await core.close();
  }
});

test("stella conversation: created once and kept out of the session lists", async () => {
  const core = await stellaCore(RUNNING);
  try {
    await core.services.stellaAgents.createStellaAgent({
      name: "Aide",
      role: "Help with the work.",
    });
    const first = await core.internals.getOrCreateStellaSession();
    assertEquals(first.stella, true);
    // A second call returns the same conversation: stella has one.
    const again = await core.internals.getOrCreateStellaSession();
    assertEquals(again.id, first.id);
    // No session list ever offers it: it is not a session the user opened.
    assertEquals(core.services.sessions.listSessions(), []);
    // It is still reachable by id, so the client can drive it.
    assertEquals(core.services.sessions.getSession(first.id)?.stella, true);
  } finally {
    await core.close();
  }
});

test("stella conversation: each agent has its own", async () => {
  const core = await stellaCore(RUNNING);
  try {
    const first = await core.services.stellaAgents.createStellaAgent({
      name: "First",
      role: "r",
    });
    const second = await core.services.stellaAgents.createStellaAgent({
      name: "Second",
      role: "r",
    });
    const a = await core.internals.getOrCreateStellaSession(first.id);
    const b = await core.internals.getOrCreateStellaSession(second.id);
    // Two agents, two conversations. A shared row would make them one person
    // with a split personality.
    assert(a.id !== b.id, `${a.id} == ${b.id}`);
    assertEquals(a.personaId, first.id);
    assertEquals(b.personaId, second.id);
    // Re-asking for the same agent returns the same conversation.
    assertEquals(
      (await core.internals.getOrCreateStellaSession(first.id)).id,
      a.id,
    );
    // Neither appears in the session list.
    assertEquals(core.services.sessions.listSessions(), []);
  } finally {
    await core.close();
  }
});

test("stella conversation: its name is the agent's, after a rename too", async () => {
  const core = await stellaCore(RUNNING);
  try {
    const agent = await core.services.stellaAgents.createStellaAgent({
      name: "Aide",
      role: "r",
    });
    const session = await core.internals.getOrCreateStellaSession(agent.id);
    assertEquals(session.name, "Aide");
    // The conversation has no name of its own: the row holds no second copy
    // that a rename would have to chase. A read after the rename answers with
    // the new name, and so does opening it again (the pool may still hold the
    // conversation from before).
    await core.services.stellaAgents.updateStellaAgent(agent.id, {
      name: "Aide 2",
    });
    assertEquals(core.services.sessions.getSession(session.id)?.name, "Aide 2");
    assertEquals(
      (await core.internals.getOrCreateStellaSession(agent.id)).name,
      "Aide 2",
    );
  } finally {
    await core.close();
  }
});

test("stella onboarding: starts once and stays out of the conversation", async () => {
  const { faux, core, agent, session } = await stellaConversation("Aide");
  try {
    // A new agent has not been set up: opening it is what starts the turn.
    assertEquals(agent.onboardedAt, null);
    faux.setResponses([fauxAssistantMessage(NO_RESPONSE)]);
    assertEquals(core.services.stellaAgents.startOnboarding(agent.id), true);
    await core.services.sessions.getAgent(session.id)!.waitForIdle();

    // The claim is recorded, so a reload or a second client is a no-op.
    assert(
      core.services.stellaAgents.getStellaAgent(agent.id)!.onboardedAt !== null,
    );
    assertEquals(core.services.stellaAgents.startOnboarding(agent.id), false);

    // The MODEL was given the instruction...
    const instruction = core.services.sessions
      .getAgent(session.id)!
      .messages.find(
        (message) =>
          message.role === "user" &&
          message.modelContent === STELLA_ONBOARDING_PROMPT,
      );
    assert(instruction !== undefined, "the setup instruction was not sent");
    // Persisted, not only in the live agent: a reload resumes the same setup
    // turn (the model still knows what it was asked to do).
    const stored = core.services.sessions.readTranscript(session.id, {})!.items;
    assert(
      stored.some(
        (message) =>
          message.role === "user" &&
          message.modelContent === STELLA_ONBOARDING_PROMPT,
      ),
      "the setup instruction was not stored",
    );

    // ...and the CONVERSATION shows none of it. The turn is a prompt with no
    // visible text: an empty prompt that attached nothing is not an entry
    // (see agent/stella-stream.ts), so reloading cannot put the app's words
    // in the user's mouth.
    const page = core.services.sessions.readStellaConversation(session.id, {})!;
    assertEquals(page.items, []);
  } finally {
    await core.close();
  }
});

test("stella onboarding: no conversation open means no setup turn", async () => {
  // The turn is delivered into an OPEN session: a conversation that was never
  // opened has no agent to receive it, so nothing is claimed and the first
  // open still starts it.
  const core = await stellaCore(RUNNING);
  try {
    const agent = await core.services.stellaAgents.createStellaAgent({
      name: "Later",
      role: "r",
    });
    assertEquals(core.services.stellaAgents.startOnboarding(agent.id), false);
    assertEquals(
      core.services.stellaAgents.getStellaAgent(agent.id)?.onboardedAt,
      null,
    );
  } finally {
    await core.close();
  }
});

/** A core whose provider offers two models, so "the agent's own choice" and
 * "the app's default" can be told apart. */
async function twoModelStellaCore(): Promise<LumiscaCore> {
  // `other` can think: a level can only be offered for a model that has one.
  const faux = fauxProvider({
    models: [{ id: "faux" }, { id: "other", reasoning: true }],
  });
  const core = forTestingCore([faux.provider]);
  core.models.models.setProvider(faux.provider);
  await core.services.models.setProviderApiKey(faux.provider.id, "faux-key");
  core.services.stellaMachines.setStellaVm(fakeVmHost(RUNNING));
  return core;
}

test("stella conversation: opens on the agent's own model", async () => {
  // The choice is made in the agent's edit dialog, before the conversation
  // exists: a user picking a model must not have to open one first.
  const core = await twoModelStellaCore();
  try {
    const agent = await core.services.stellaAgents.createStellaAgent({
      name: "Aide",
      role: "r",
    });
    await core.services.stellaAgents.updateStellaAgent(agent.id, {
      model: { provider: "faux", modelId: "other" },
    });
    const session = await core.internals.getOrCreateStellaSession(agent.id);
    assertEquals(session.modelProvider, "faux");
    assertEquals(session.modelId, "other");
  } finally {
    await core.close();
  }
});

test("stella conversation: an unset model follows the app's default", async () => {
  const core = await twoModelStellaCore();
  try {
    const agent = await core.services.stellaAgents.createStellaAgent({
      name: "Aide",
      role: "r",
    });
    core.settings.set(
      DEFAULT_MODEL_KEY,
      JSON.stringify({ provider: "faux", modelId: "other" }),
    );
    const session = await core.internals.getOrCreateStellaSession(agent.id);
    // Whatever the default resolves to, it is not the agent's to choose.
    assertEquals(session.modelId, "other");
    assertEquals(
      core.services.stellaAgents.getStellaAgent(agent.id)?.model,
      null,
    );

    // The conversation row froze the pair it resolved when it was created,
    // while the dialog kept saying "default". Moving the default has to move
    // the row as well: the row is what a run reads.
    core.settings.set(
      DEFAULT_MODEL_KEY,
      JSON.stringify({ provider: "faux", modelId: "faux" }),
    );
    const moved = await core.internals.getOrCreateStellaSession(agent.id);
    assertEquals(moved.id, session.id);
    assertEquals(moved.modelId, "faux");
    assertEquals(
      core.services.sessions.getSession(session.id)?.modelId,
      "faux",
    );

    // An explicit choice is not the default, so the default moving past it
    // leaves it alone.
    await core.services.stellaAgents.updateStellaAgent(agent.id, {
      model: { provider: "faux", modelId: "other" },
    });
    core.settings.set(
      DEFAULT_MODEL_KEY,
      JSON.stringify({ provider: "faux", modelId: "faux" }),
    );
    assertEquals(
      (await core.internals.getOrCreateStellaSession(agent.id)).modelId,
      "other",
    );
  } finally {
    await core.close();
  }
});

test("stella conversation: the dialog's model choice moves the conversation", async () => {
  // The regression this pins: the model used to be settable only from the
  // settings dialog, which needed an open conversation. The choice lives on
  // the agent now, and the conversation row follows it — the row is what the
  // run reads.
  const core = await twoModelStellaCore();
  try {
    const agent = await core.services.stellaAgents.createStellaAgent({
      name: "Aide",
      role: "r",
    });
    const session = await core.internals.getOrCreateStellaSession(agent.id);
    const fallback = session.modelId;
    const chosen = fallback === "faux" ? "other" : "faux";

    await core.services.stellaAgents.updateStellaAgent(agent.id, {
      model: { provider: "faux", modelId: chosen },
    });
    assertEquals(
      core.services.sessions.getSession(session.id)?.modelId,
      chosen,
    );
    // The choice is on the agent too, so the sidebar's row (and the dialog
    // that reads it) shows it without opening the conversation.
    assertEquals(
      core.services.stellaAgents.getStellaAgent(agent.id)?.model?.modelId,
      chosen,
    );
    assertEquals(
      core.services.stellaAgents.listStellaAgentSummaries()[0]?.model?.modelId,
      chosen,
    );

    // Clearing it returns the conversation to the app's default model.
    await core.services.stellaAgents.updateStellaAgent(agent.id, {
      model: null,
    });
    assertEquals(
      core.services.sessions.getSession(session.id)?.modelId,
      fallback,
    );
    assertEquals(
      core.services.stellaAgents.getStellaAgent(agent.id)?.model,
      null,
    );
  } finally {
    await core.close();
  }
});

test("stella conversation: a model the catalog does not have is refused", async () => {
  const core = await twoModelStellaCore();
  try {
    const agent = await core.services.stellaAgents.createStellaAgent({
      name: "Aide",
      role: "r",
    });
    await assertRejects(
      () =>
        core.services.stellaAgents.updateStellaAgent(agent.id, {
          model: { provider: "faux", modelId: "retired" },
        }),
      CoreError,
      "Model not found",
    );
    // Nothing was written: a refused save leaves the row as it was.
    assertEquals(
      core.services.stellaAgents.getStellaAgent(agent.id)?.model,
      null,
    );
  } finally {
    await core.close();
  }
});

test("stella agent: the thinking level is stored with the same save", async () => {
  // The dialog saves the name, the model and the strength in one request, and
  // Cancel must leave all of them alone — which is why the level is not
  // written when it is picked.
  const core = await twoModelStellaCore();
  try {
    const agent = await core.services.stellaAgents.createStellaAgent({
      name: "Aide",
      role: "r",
    });
    const updated = await core.services.stellaAgents.updateStellaAgent(
      agent.id,
      {
        name: "Aide 2",
        thinkingLevel: { provider: "faux", modelId: "other", level: "high" },
      },
    );
    assertEquals(updated.name, "Aide 2");
    assertEquals(
      core.services.stellaAgents.getStellaAgent(agent.id)?.name,
      "Aide 2",
    );
    // The level belongs to the model, so it is read back through the model
    // (the composer and the model settings show the same value).
    assertEquals(
      core.services.sessions.getModelThinkingLevel("faux", "other"),
      "high",
    );
  } finally {
    await core.close();
  }
});

test("stella agent: a level the model does not offer is refused", async () => {
  const core = await twoModelStellaCore();
  try {
    const agent = await core.services.stellaAgents.createStellaAgent({
      name: "Aide",
      role: "r",
    });
    // "max" needs an explicit entry in the model's level map, which this one
    // does not publish — the dialog would not have offered it.
    await assertRejects(
      () =>
        core.services.stellaAgents.updateStellaAgent(agent.id, {
          name: "Renamed",
          thinkingLevel: { provider: "faux", modelId: "other", level: "max" },
        }),
      CoreError,
      "does not support",
    );
    // Refused before anything was written: the name did not land either.
    assertEquals(
      core.services.stellaAgents.getStellaAgent(agent.id)?.name,
      "Aide",
    );
    assertEquals(
      core.services.sessions.getModelThinkingLevel("faux", "other"),
      "off",
    );
  } finally {
    await core.close();
  }
});

test("stella conversation: deleting an agent takes its conversation", async () => {
  const core = await stellaCore(RUNNING);
  try {
    const agent = await core.services.stellaAgents.createStellaAgent({
      name: "Gone",
      role: "r",
    });
    const session = await core.internals.getOrCreateStellaSession(agent.id);
    // The agent's own MCP config may hold tokens; it must go with the row.
    core.services.mcp.setAgentMcpConfig(agent.id, '{"mcpServers":{}}');
    assertEquals(core.services.mcp.getAgentMcpInfo(agent.id).exists, true);
    await core.services.stellaAgents.deleteStellaAgent(agent.id);
    assertEquals(core.services.sessions.getSession(session.id), undefined);
    assertEquals(core.services.stellaAgents.listStellaAgents(), []);
    assertEquals(core.services.mcp.getAgentMcpInfo(agent.id).exists, false);
  } finally {
    await core.close();
  }
});

test("stella agents: an icon is stored, replaced and cleared as one file", async () => {
  const core = await stellaCore(RUNNING);
  try {
    const agent = await core.services.stellaAgents.createStellaAgent({
      name: "Aide",
      role: "r",
    });
    assertEquals(agent.icon, "");

    const first = await core.services.stellaAgents.updateStellaAgent(agent.id, {
      icon: { bytes: MINI_PNG, extension: ".png" },
    });
    assertEquals(
      first.icon,
      core.services.stellaAgents.getStellaAgent(agent.id)?.icon,
    );
    const firstFile = await core.services.stellaAgents.resolveStellaAgentIcon(
      agent.id,
      first.icon,
    );
    assertEquals(firstFile?.mimeType, "image/png");

    // Replacing writes a new file and drops the one it replaced: an icon URL
    // is cacheable forever, so the name has to change with the picture.
    const second = await core.services.stellaAgents.updateStellaAgent(
      agent.id,
      {
        icon: { bytes: MINI_PNG, extension: ".png" },
      },
    );
    assert(second.icon !== first.icon);
    assert(
      (await core.services.stellaAgents.resolveStellaAgentIcon(
        agent.id,
        second.icon,
      )) !== undefined,
    );
    assertEquals(
      await core.services.stellaAgents.resolveStellaAgentIcon(
        agent.id,
        first.icon,
      ),
      undefined,
    );

    // Clearing returns the row to its initial and removes the file.
    const cleared = await core.services.stellaAgents.updateStellaAgent(
      agent.id,
      { icon: null },
    );
    assertEquals(cleared.icon, "");
    assertEquals(
      await core.services.stellaAgents.resolveStellaAgentIcon(
        agent.id,
        second.icon,
      ),
      undefined,
    );
    // Clearing twice is a no-op, not a failure.
    assertEquals(
      (
        await core.services.stellaAgents.updateStellaAgent(agent.id, {
          icon: null,
        })
      ).icon,
      "",
    );
  } finally {
    await core.close();
  }
});

test("stella agents: deleting an agent drops its icon files", async () => {
  const core = await stellaCore(RUNNING);
  try {
    const agent = await core.services.stellaAgents.createStellaAgent({
      name: "Gone",
      role: "r",
    });
    const withIcon = await core.services.stellaAgents.updateStellaAgent(
      agent.id,
      {
        icon: { bytes: MINI_PNG, extension: ".png" },
      },
    );
    await core.services.stellaAgents.deleteStellaAgent(agent.id);
    // The picture belonged to the agent; nothing can name it now.
    assertEquals(
      await core.services.stellaAgents.resolveStellaAgentIcon(
        agent.id,
        withIcon.icon,
      ),
      undefined,
    );
  } finally {
    await core.close();
  }
});

test("stella agents: a patch for a missing agent is refused", async () => {
  const core = await stellaCore(RUNNING);
  try {
    // The user deleted the agent while the picture was being saved.
    await assertRejects(
      () =>
        core.services.stellaAgents.updateStellaAgent("gone", {
          icon: { bytes: MINI_PNG, extension: ".png" },
        }),
      CoreError,
      "Agent not found",
    );
    await assertRejects(
      () =>
        core.services.stellaAgents.updateStellaAgent("gone", { icon: null }),
      CoreError,
      "Agent not found",
    );
    await assertRejects(
      () =>
        core.services.stellaAgents.updateStellaAgent("gone", { name: "New" }),
      CoreError,
      "Agent not found",
    );
  } finally {
    await core.close();
  }
});

test("stella agents: an icon that is not an image is refused by the core", async () => {
  const core = await stellaCore(RUNNING);
  try {
    const agent = await core.services.stellaAgents.createStellaAgent({
      name: "Aide",
      role: "r",
    });
    const error = await assertRejects(
      () =>
        core.services.stellaAgents.updateStellaAgent(agent.id, {
          icon: {
            bytes: new TextEncoder().encode("<html></html>"),
            extension: ".png",
          },
        }),
      CoreError,
    );
    assertEquals(error.kind, "invalid");
    // The row is untouched: a refused picture must not look like a change.
    assertEquals(core.services.stellaAgents.getStellaAgent(agent.id)?.icon, "");
  } finally {
    await core.close();
  }
});

test("stella agents: a rename is checked like a creation", async () => {
  const core = await stellaCore(RUNNING);
  try {
    const first = await core.services.stellaAgents.createStellaAgent({
      name: "First",
      role: "r",
    });
    await core.services.stellaAgents.createStellaAgent({
      name: "Second",
      role: "r",
    });

    // The sidebar's rule is the same in both directions: two rows the user
    // cannot tell apart (compared case-insensitively).
    const taken = await assertRejects(
      () =>
        core.services.stellaAgents.updateStellaAgent(first.id, {
          name: "second",
        }),
      CoreError,
    );
    assertEquals(taken.kind, "conflict");
    assertEquals(
      core.services.stellaAgents.getStellaAgent(first.id)?.name,
      "First",
    );

    // Keeping one's own name is not a conflict with itself, however it is
    // capitalized: the dialog saves a name on every submit, and a user who
    // only changed the picture must not be refused.
    assertEquals(
      (
        await core.services.stellaAgents.updateStellaAgent(first.id, {
          name: "FIRST",
        })
      ).name,
      "FIRST",
    );

    // An empty name is refused rather than replaced by the default: clearing
    // the field is not a request to be called "Agent".
    const empty = await assertRejects(
      () =>
        core.services.stellaAgents.updateStellaAgent(first.id, { name: "   " }),
      Error,
    );
    assert(empty.message.includes("must not be empty"), empty.message);
    assertEquals(
      core.services.stellaAgents.getStellaAgent(first.id)?.name,
      "FIRST",
    );
  } finally {
    await core.close();
  }
});

test("stella agents: a name and a picture land together", async () => {
  const core = await stellaCore(RUNNING);
  try {
    const agent = await core.services.stellaAgents.createStellaAgent({
      name: "Old",
      role: "r",
    });
    const updated = await core.services.stellaAgents.updateStellaAgent(
      agent.id,
      {
        name: "New",
        icon: { bytes: MINI_PNG, extension: ".png" },
      },
    );
    assertEquals(updated.name, "New");
    assert(updated.icon !== "", "the picture was not recorded");
    assertEquals(
      core.services.stellaAgents.getStellaAgent(agent.id)?.name,
      "New",
    );

    // A refused name costs nothing: the picture must not be written for a
    // patch that does not happen (the dialog saves both, so half of it would
    // look like the save worked).
    const refused = await assertRejects(
      () =>
        core.services.stellaAgents.updateStellaAgent(agent.id, {
          name: " ",
          icon: { bytes: MINI_PNG, extension: ".png" },
        }),
      Error,
    );
    assert(refused.message.includes("must not be empty"), refused.message);
    assertEquals(
      core.services.stellaAgents.getStellaAgent(agent.id)?.icon,
      updated.icon,
    );
  } finally {
    await core.close();
  }
});

test("stella conversation: its system prompt is the machine's, not the name", async () => {
  const core = await stellaCore(RUNNING);
  try {
    const agent = await core.services.stellaAgents.createStellaAgent({
      name: "Aide",
      role: "You keep notes and check facts.",
    });
    const session = await core.internals.getOrCreateStellaSession(agent.id);
    const prompt = session.systemPrompt ?? "";
    // The name is a LABEL the user can change at any time, so it is not in
    // the prompt: a snapshot would either freeze the old one (the agent
    // introducing itself under a name the user already replaced) or cost the
    // provider's cached prefix on every rename.
    assertEquals(prompt.includes("Aide"), false, prompt.slice(0, 200));
    // What it IS told: the opening line every stella conversation shares,
    // and the role the user wrote for this agent.
    assert(
      prompt.startsWith("You are a helpful assistant."),
      prompt.slice(0, 120),
    );
    assert(
      prompt.includes("You keep notes and check facts."),
      prompt.slice(0, 300),
    );
    // The machine framing, not the folder-less chat one.
    assert(
      prompt.includes("inside a Linux desktop"),
      `prompt: ${prompt.slice(0, 200)}`,
    );
    assert(prompt.includes("/home/agent"), prompt.slice(0, 400));
    // And it is not told it cannot run anything (the chat prompt's opening).
    assert(
      !prompt.includes("running without a file workspace"),
      prompt.slice(0, 200),
    );
    // Root inside the machine is part of the machine: the agent is told its
    // account and that sudo needs no password. A prompt that stayed silent
    // would leave it assuming it cannot install anything.
    assert(prompt.includes("`agent`"), prompt.slice(0, 800));
    assert(prompt.includes("sudo"), prompt.slice(0, 800));
    assert(
      prompt.includes("passwordless"),
      `the prompt must say sudo needs no password: ${prompt.slice(0, 800)}`,
    );
  } finally {
    await core.close();
  }
});

test("stella conversation: an agent without a role still gets the opening line", async () => {
  const core = await stellaCore(RUNNING);
  try {
    // The create form's role is optional, so this is a normal agent: it gets
    // the shared opening line and nothing after it on that line (no dangling
    // space, no empty quotation marks).
    const agent = await core.services.stellaAgents.createStellaAgent({
      name: "Quiet",
      role: "",
    });
    const session = await core.internals.getOrCreateStellaSession(agent.id);
    const prompt = session.systemPrompt ?? "";
    assert(
      prompt.startsWith("You are a helpful assistant.\n"),
      JSON.stringify(prompt.slice(0, 60)),
    );
    assertEquals(prompt.includes("Quiet"), false, prompt.slice(0, 120));
  } finally {
    await core.close();
  }
});

test("stella tool set: eval is absent, the screen tools present", () => {
  const faux = fauxProvider();
  const screen: VmScreen = {
    screenshot: () => Promise.resolve(new Uint8Array()),
    move: () => Promise.resolve(),
    click: () => Promise.resolve(),
    drag: () => Promise.resolve(),
    type: () => Promise.resolve(),
    key: () => Promise.resolve(),
    scroll: () => Promise.resolve(),
  };
  // A workspace is what the tool factory takes; stella's own is folder-less.
  const workspace = {
    id: "w",
    name: "stella",
    folders: [],
    createdAt: 0,
    chat: true,
  };
  const tools = createStellaTools({
    backends: hostBackends(workspace),
    skills: () => [],
    screen: createVmTools({ screen }),
    history: createHistorySearchTool({ entries: () => [] }),
    todo: new TodoHub("s1", () => {}),
    sendChat: {
      store: new SessionAttachmentStore(
        fsSync.mkdtempSync(pathJoin(osTmpdir(), "lumisca-stella-attach-")),
      ),
      sessionId: "s1",
    },
  });
  const names = tools.map((tool) => tool.name);
  // The coding tools are there: the file surface and the shell.
  for (const expected of ["read", "write", "edit", "list_dir", "bash"]) {
    assert(
      names.includes(expected),
      `missing ${expected}: ${names.join(", ")}`,
    );
  }
  // Searching is the shell's job (the same rule code mode follows), so
  // there are no dedicated search tools to learn.
  for (const gone of ["grep", "glob"]) {
    assertEquals(names.includes(gone), false, `${gone} must not exist at all`);
  }
  // ...and eval is not: it would run JavaScript in the SERVER process, which
  // is the one thing a stella session must not be able to reach.
  assertEquals(names.includes("eval"), false);
  // The machine's screen is preloaded, not discoverable.
  assert(names.includes("vm_screenshot"), names.join(", "));
  assert(names.includes("vm_act"), names.join(", "));
  // So is the conversation's own history: the turns a checkpoint condensed
  // away are unreachable without it. A caller that passes no history tool
  // (nothing to search) simply has none.
  assert(names.includes("history_search"), names.join(", "));
  // The identity and agent_create are NOT here: they belong to the
  // conversation's own agent, so they are discoverable (tool_search) and
  // live in the session's main registry only — a sub-agent must not rewrite
  // its parent's identity or create siblings, so this set does not take
  // them as options at all.
  assertEquals(names.includes("identity"), false);
  assertEquals(names.includes("agent_create"), false);
  // todo is preloaded even though the conversation has no progress panel:
  // the plan is how a run remembers a request with more than one part (see
  // createStellaTools), not something the panel was for.
  assert(names.includes("todo"), names.join(", "));
  // ask is absent: stella's conversation has no panel that could show the
  // question, and a blocked run has no way back.
  assertEquals(names.includes("ask"), false);
  // visual and chat_attach are gone: the conversation's only channel is
  // send_chat, which carries the words and files of one message. An image
  // goes with the message rather than being published and linked; a card is
  // written into the message's own text, so it needs no tool.
  assertEquals(names.includes("visual"), false);
  assertEquals(names.includes("chat_attach"), false);
  assertEquals(names.includes("chat_ui"), false);
  assert(names.includes("send_chat"), names.join(", "));
  void faux;
});

test("stella tool set: the conversation's tools are preloaded", () => {
  // Built the way the factory builds it (tools/toolsets.ts), not copied by
  // hand — the hand-written list this replaced had already drifted once.
  const db = LumiscaDb.openInMemory();
  const screen: VmScreen = {
    screenshot: () => Promise.resolve(new Uint8Array()),
    move: () => Promise.resolve(),
    click: () => Promise.resolve(),
    drag: () => Promise.resolve(),
    type: () => Promise.resolve(),
    key: () => Promise.resolve(),
    scroll: () => Promise.resolve(),
  };
  const stellaTools = createStellaTools({
    backends: hostBackends({
      id: "w",
      name: "stella",
      folders: [],
      createdAt: 0,
      chat: true,
    }),
    skills: () => [],
    screen: createVmTools({ screen }),
    history: createHistorySearchTool({ entries: () => [] }),
    todo: new TodoHub("s1", () => {}),
    sendChat: {
      store: new SessionAttachmentStore(
        fsSync.mkdtempSync(pathJoin(osTmpdir(), "lumisca-stella-sections-")),
      ),
      sessionId: "s1",
    },
    background: new BackgroundProcessManager(),
    task: new TaskHub({
      sessionId: "s1",
      mainAgentId: "s1-main",
      // Nothing spawns in this test; the hub still restores and settles
      // the session rows when it is built, so it needs a store.
      agents: createAgentRepo(db),
      messages: createMessageRepo(db),
      resolveRuntime: () => {
        throw new Error("no sub-agent run in this test");
      },
      streamFn: (() => {
        throw new Error("no sub-agent run in this test");
      }) as unknown as StreamFn,
      emit: () => {},
    }),
  }).map((tool) => tool.name);

  // The tools the conversation itself needs: one silently missing would
  // make the checks below vacuous.
  for (const expected of ["history_search", "vm_screenshot", "send_chat"]) {
    assertEquals(
      stellaTools.includes(expected),
      true,
      `${expected} must be built`,
    );
  }
  // The tools that belong to the conversation's own agent are discoverable
  // instead (main registry), so they are absent here by design.
  for (const discoverable of ["identity", "agent_create"]) {
    assertEquals(
      stellaTools.includes(discoverable),
      false,
      `${discoverable} must be discoverable, not preloaded`,
    );
  }
  // `todo` is built without a panel: the plan is the run's memory of a
  // request with more than one part, not something the conversation draws.
  assertEquals(stellaTools.includes("todo"), true, "stella must build todo");
  // `ask` is still absent: the same conversation has no panel to answer it
  // in, and a blocking question would leave the run waiting for nothing.
  assertEquals(stellaTools.includes("ask"), false, "stella must not ask");
});

/** A core with a running machine, one agent and its conversation open.
 * The faux provider is the core's own: a second one would script a model
 * nothing is listening to. `options` reaches the provider, which is how a
 * test gives the model a context window (compaction needs one). */
async function stellaConversation(name: string, options: FauxOptions = {}) {
  const faux = fauxProvider(options);
  const core = forTestingCore([faux.provider], () => ({}), recordingRunner());
  core.models.models.setProvider(faux.provider);
  await core.services.models.setProviderApiKey(faux.provider.id, "faux-key");
  core.services.stellaMachines.setStellaVm(fakeVmHost(RUNNING));
  const agent = await core.services.stellaAgents.createStellaAgent({
    name,
    role: "r",
  });
  const session = await core.internals.getOrCreateStellaSession(agent.id);
  return { faux, core, agent, session };
}

/** The text of the last history_search tool result of a session. */
function lastHistoryResult(core: LumiscaCore, sessionId: string): string {
  const result = core.services.sessions
    .getAgent(sessionId)!
    .messages.findLast(
      (message) =>
        message.role === "toolResult" && message.toolName === "history_search",
    );
  if (result === undefined || result.role !== "toolResult") {
    throw new Error("history_search did not run");
  }
  return result.content
    .map((block) => (block.type === "text" ? block.text : ""))
    .join("");
}

test("stella conversation: history_search is preloaded and reads its own rows", async () => {
  const { faux, core, session } = await stellaConversation("Solo");
  try {
    // Preloaded for a real stella session — not only for a hand-built tool
    // set. Proved by the call below succeeding: the prompt no longer names
    // its tools (see system-prompt.ts), so the transcript cannot show it.

    faux.setResponses([fauxAssistantMessage("Noted.")]);
    await promptSession(core, session.id, "The code word is pelican.");

    faux.setResponses([
      fauxAssistantMessage(
        [fauxToolCall("history_search", { query: "pelican" })],
        { stopReason: "toolUse" },
      ),
      fauxAssistantMessage("found it"),
    ]);
    await promptSession(core, session.id, "Which code word did I give you?");

    // The earlier turn came back from the message store: its words and the
    // count line are both in the result.
    const text = lastHistoryResult(core, session.id);
    assert(text.includes("Found 1 message(s)"), text);
    assert(text.includes("The code word is pelican."), text);
  } finally {
    await core.close();
  }
});

test("stella conversation: the background-command tools are preloaded", async () => {
  // Regression (issue #30): the factory built the background manager only
  // for non-chat workspaces, and stella's row lives in the chat one; the
  // tool set also lost the hub when the registries were split. Together they
  // removed async_bash from every stella conversation. Opened through the
  // factory, not built by hand, so either missing wire fails this test.
  const { core, session } = await stellaConversation("Builder");
  try {
    const names = core.services.sessions.getAgent(session.id)!.toolNames;
    for (const expected of [
      "async_bash",
      "async_bash_status",
      "async_bash_kill",
    ]) {
      assert(
        names.includes(expected),
        `missing ${expected}: ${names.join(", ")}`,
      );
    }
  } finally {
    await core.close();
  }
});

test("stella conversation: the transfer tools are found with tool_search", async () => {
  // `share_upload` / `share_download` have no use until a folder is lent, so
  // they cost nothing in the context: they live in the session registry, and
  // the lent-folder announcement is what tells the agent they exist.
  const { faux, core, session } = await stellaConversation("Courier");
  try {
    const preloaded = core.services.sessions.getAgent(session.id)!.toolNames;
    for (const name of ["share_upload", "share_download"]) {
      assertEquals(preloaded.includes(name), false, `${name} is preloaded`);
    }

    faux.setResponses([
      fauxAssistantMessage([fauxToolCall("tool_search", { query: "share" })], {
        stopReason: "toolUse",
      }),
      fauxAssistantMessage("Found them."),
    ]);
    await promptSession(
      core,
      session.id,
      "Which tools move files to a folder the user lent?",
    );

    const result = core.services.sessions
      .getAgent(session.id)!
      .messages.find((message) => message.role === "toolResult");
    assert(result !== undefined, "the search produced no result");
    const text = JSON.stringify(result);
    assert(text.includes("share_upload"), text);
    assert(text.includes("share_download"), text);
  } finally {
    await core.close();
  }
});

test("stella conversation: the folder tools are found with tool_search", async () => {
  // Neither `share_request` nor `share_disconnect` has a use until the user
  // lends something, so they cost nothing in the context: they live in the
  // session registry, and the built-in folder-share skill is what tells the
  // agent they exist.
  const { faux, core, session } = await stellaConversation("Lender");
  try {
    const preloaded = core.services.sessions.getAgent(session.id)!.toolNames;
    for (const name of ["share_request", "share_disconnect"]) {
      assertEquals(preloaded.includes(name), false, `${name} is preloaded`);
    }

    faux.setResponses([
      fauxAssistantMessage(
        [fauxToolCall("tool_search", { query: "lend folder" })],
        {
          stopReason: "toolUse",
        },
      ),
      fauxAssistantMessage("Found them."),
    ]);
    await promptSession(
      core,
      session.id,
      "Which tools ask the user for a folder?",
    );

    const result = core.services.sessions
      .getAgent(session.id)!
      .messages.find((message) => message.role === "toolResult");
    assert(result !== undefined, "the search produced no result");
    const text = JSON.stringify(result);
    assert(text.includes("share_request"), text);
    assert(text.includes("share_disconnect"), text);
  } finally {
    await core.close();
  }
});

test("stella conversation: share_request blocks the run until a folder is lent", async () => {
  // The wait is real (see share/request.ts): the tool call does not return
  // until the user answers, so the core's snapshot carries the pending
  // request and the answer comes back through the core's own method — the
  // route the server's share endpoints use.
  const { faux, core, session } = await stellaConversation("Asker");
  try {
    faux.setResponses([
      // Discovered first, as the skill teaches: the tool is not in the
      // run's tool set until tool_search hands it over.
      fauxAssistantMessage(
        [fauxToolCall("tool_search", { query: "lend folder" })],
        { stopReason: "toolUse" },
      ),
      fauxAssistantMessage(
        [
          fauxToolCall("tool_call", {
            name: "share_request",
            args: { reason: "read the exports" },
          }),
        ],
        { stopReason: "toolUse" },
      ),
      fauxAssistantMessage("Thanks."),
    ]);
    const running = promptSession(
      core,
      session.id,
      "Read the CSV exports in my Downloads folder",
    );
    // The card's state, as a reconnecting client would read it.
    let pending = core.services.interruptions.getPendingShareRequest(
      session.id,
    );
    for (let index = 0; index < 100 && pending === null; index += 1) {
      await new Promise((resolve) => setTimeout(resolve, 10));
      pending = core.services.interruptions.getPendingShareRequest(session.id);
    }
    assert(pending !== null, "the request never reached the snapshot");
    assertEquals(pending.kind, "lend");
    if (pending.kind === "lend") {
      assertEquals(pending.reason, "read the exports");
    }

    core.services.interruptions.finishShareLend(session.id, pending.toolCallId);
    await running;
    // The card is gone once the run moves on.
    assertEquals(
      core.services.interruptions.getPendingShareRequest(session.id),
      null,
    );
    // The tool result names no folder (nothing was lent in this test), so a
    // model cannot read a path out of an answer that lent nothing.
    const results = core.services.sessions
      .getAgent(session.id)!
      .messages.filter((message) => message.role === "toolResult");
    const text = JSON.stringify(results.at(-1));
    assert(text.includes("shared a folder"), text);
    assertEquals(text.includes("/lend/exports"), false, text);
  } finally {
    await core.close();
  }
});

test("stella conversation: todo keeps a plan the conversation does not draw", async () => {
  const { faux, core, session } = await stellaConversation("Planner");
  try {
    // The tool is preloaded (the factory hands the session's hub to the
    // tool set), so a run with two requests does not have to find it first.
    faux.setResponses([
      fauxAssistantMessage(
        [
          fauxToolCall("todo", {
            phases: [
              {
                name: "修正",
                tasks: [
                  { name: "余白を直す", status: "in_progress" },
                  { name: "色を直す" },
                ],
              },
            ],
          }),
        ],
        { stopReason: "toolUse" },
      ),
      fauxAssistantMessage("両方直します。"),
    ]);
    await promptSession(core, session.id, "余白と色を直して");

    // The plan belongs to the session, so it is there after the turn...
    const plan = core.services.sessions.getTodo(session.id);
    assertEquals(
      plan.map((phase) => phase.name),
      ["修正"],
    );
    assertEquals(
      plan[0]!.tasks.map((task) => [task.name, task.status]),
      [
        ["余白を直す", "in_progress"],
        ["色を直す", "pending"],
      ],
    );

    // ...and it stays out of the conversation: no tool row and no plan, only
    // what was said. The projection drops the call and its result.
    const page = core.services.sessions.readStellaConversation(session.id, {})!;
    assertEquals(
      page.items.map((entry) => [entry.role, entry.text]),
      [
        ["user", "余白と色を直して"],
        ["assistant", "両方直します。"],
      ],
    );
  } finally {
    await core.close();
  }
});

test("stella conversation: a run that says nothing leaves nothing on screen", async () => {
  // Silence is the deliberate act. The default is that a turn's text is the
  // reply (see the next test), so a run that has nothing to add writes the
  // sentinel instead of relying on a forgotten `send_chat` to hide it.
  const { faux, core, session } = await stellaConversation("Quiet");
  try {
    faux.setResponses([fauxAssistantMessage(NO_RESPONSE)]);
    await promptSession(core, session.id, "定期チェックを実行して");

    const page = core.services.sessions.readStellaConversation(session.id, {})!;
    // The prompt is there; the sentinel is not a message.
    assertEquals(
      page.items.map((entry) => entry.role),
      ["user"],
    );
    assertEquals(page.items[0]?.text, "定期チェックを実行して");

    // It IS in the model's history: the notes are what the model reasons
    // with, and dropping them would make the next turn amnesiac.
    assert(
      core.services.sessions
        .getAgent(session.id)!
        .messages.some((message) => message.role === "assistant"),
      "the agent's own turn stays in its history",
    );
  } finally {
    await core.close();
  }
});

test("stella conversation: the agent's reply is what the store serves", async () => {
  // The regression this pins: the live stream projected the assistant's text
  // (see stella-stream.ts), but the store's conversation scope still selected
  // only prompts and `send_chat` results. A reply was on screen until the next
  // snapshot — a reload, a reconnect, a window opened again — and then gone,
  // while the prompts remained. The stream and the store must draw the same
  // conversation.
  const { faux, core, session, agent } = await stellaConversation("Answerer");
  try {
    faux.setResponses([fauxAssistantMessage("了解しました。進めます。")]);
    await promptSession(core, session.id, "お願いします");

    // The newest window of the conversation, as a client re-opening it reads.
    const page = core.services.sessions.readStellaConversation(session.id, {})!;
    assertEquals(
      page.items.map((entry) => [entry.role, entry.text]),
      [
        ["user", "お願いします"],
        ["assistant", "了解しました。進めます。"],
      ],
    );

    // The sidebar's second line is the same projection: the newest thing the
    // conversation shows is the reply, not the prompt before it.
    const row = core.services.stellaAgents
      .listStellaAgentSummaries()
      .find((item) => item.id === agent.id);
    assertEquals(row?.preview?.kind, "text");
    if (row?.preview?.kind !== "text") throw new Error("unreachable");
    assertEquals(row.preview.text, "了解しました。進めます。");
    // The single-row read the list's stream uses after a rewind answers the
    // same line the whole list answers.
    assertEquals(
      core.services.stellaAgents.agentPreview(agent.id),
      row.preview,
    );
  } finally {
    await core.close();
  }
});

test("stella conversation: a prompt sent mid-run survives a re-read", async () => {
  // A prompt sent while the agent works is announced at once but stays in
  // the run's queue until the next turn boundary. A conversation reopened
  // mid-run rebuilds its transcript from the snapshot, so the snapshot must
  // carry the queue: without it the message disappeared until the run
  // drained the queue.
  const { faux, core, session } = await stellaConversation("Interrupted");
  try {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    faux.setResponses([
      async () => {
        await gate;
        return fauxAssistantMessage("最初の返事です。");
      },
      fauxAssistantMessage("2つ目の返事です。"),
    ]);

    core.services.sessions.startPrompt(session.id, "最初の依頼");
    const agent = core.services.sessions.getAgent(session.id)!;
    while (!agent.isStreaming) {
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    // Past the millisecond of the first prompt, so the two carry their own
    // timestamps.
    await new Promise((resolve) => setTimeout(resolve, 10));
    core.services.sessions.startPrompt(session.id, "追加の依頼");

    const midRun = core.services.sessions.readStellaConversation(
      session.id,
      {},
    )!;
    assertEquals(
      midRun.items.map((entry) => [entry.role, entry.text]),
      [
        ["user", "最初の依頼"],
        ["user", "追加の依頼"],
      ],
    );

    release();
    await agent.waitForIdle();

    // Drained: both prompts are rows, each exactly once, in the order the
    // conversation keeps.
    const settled = core.services.sessions.readStellaConversation(
      session.id,
      {},
    )!;
    assertEquals(
      settled.items.map((entry) => [entry.role, entry.text]),
      [
        ["user", "最初の依頼"],
        ["assistant", "最初の返事です。"],
        ["user", "追加の依頼"],
        ["assistant", "2つ目の返事です。"],
      ],
    );
  } finally {
    await core.close();
  }
});

test("stella conversation: what send_chat sends is the conversation", async () => {
  const { faux, core, session } = await stellaConversation("Aide");
  try {
    const json = JSON.stringify({
      version: 1,
      state: {},
      root: "screen",
      elements: {
        screen: { type: "Screen", children: ["h"] },
        h: { type: "Heading", props: { text: "Hi" } },
      },
    });
    faux.setResponses([
      fauxAssistantMessage(
        [
          // The working notes: never shown.
          { type: "text", text: "まず報告を送ろう。" },
          fauxToolCall(
            "send_chat",
            {
              // The card is written into the message's own text (see
              // shared/chat-ui/segments.ts): words, a block, more words.
              text: `3件の不具合を直しました。\n\n\`\`\`ui\n${json}\n\`\`\``,
            },
            "call-1",
          ),
        ],
        { stopReason: "toolUse" },
      ),
      // A second turn that has nothing to add: silence, spelled out.
      fauxAssistantMessage(NO_RESPONSE),
    ]);
    await promptSession(core, session.id, "直して");

    const page = core.services.sessions.readStellaConversation(session.id, {})!;
    const entries = page.items;
    assertEquals(
      entries.map((entry) => entry.role),
      ["user", "assistant"],
    );
    const sent = entries[1]!;
    assertEquals(sent.text, "3件の不具合を直しました。");
    assertEquals(sent.segments, [
      { type: "text", text: "3件の不具合を直しました。" },
      { type: "app", json },
    ]);
    assertEquals(sent.attachments, []);

    // The words also went nowhere near the tool's model-facing result: a
    // message is in the transcript once (as the call's arguments), and the
    // receipt is all the model reads back.
    const result = core.services.sessions
      .getAgent(session.id)!
      .messages.find(
        (message) =>
          message.role === "toolResult" && message.toolName === "send_chat",
      );
    assert(result !== undefined, "send_chat must have run");
    if (result.role !== "toolResult") throw new Error("unreachable");
    const receipt = result.content
      .map((block) => (block.type === "text" ? block.text : ""))
      .join("");
    assertEquals(receipt.includes("3件の不具合を直しました。"), false, receipt);
    assert(receipt.includes("Sent"), receipt);
  } finally {
    await core.close();
  }
});

test("stella conversation: a tool-heavy run still shows the conversation", async () => {
  // The screen draws entries, not rows. A page that counted raw rows filled
  // up on the tool traffic of one run and projected to zero entries, and the
  // newest window then answered "empty, with nothing before it" — during a
  // run, exactly when the dots are showing. The client could never recover:
  // every resync asked for the same window and got the same nothing, so
  // looking away from a working agent and back left the conversation blank.
  const { faux, core, session } = await stellaConversation("Surveyor");
  try {
    // A prompt, then one turn that runs more tools than a page holds rows.
    faux.setResponses([fauxAssistantMessage("まず調べます。")]);
    await promptSession(core, session.id, "調べて");

    const responses = [];
    for (let i = 0; i < 25; i++) {
      responses.push(
        fauxAssistantMessage(
          [fauxToolCall("history_search", { query: `probe-${i}` })],
          { stopReason: "toolUse" },
        ),
      );
    }
    responses.push(fauxAssistantMessage("done"));
    faux.setResponses(responses);
    await promptSession(core, session.id, "詳しく");

    const page = core.services.sessions.readStellaConversation(session.id, {})!;
    // Both exchanges are in the newest window — the page counts entries, so
    // the 25 tool rows between them cannot crowd the conversation out of it.
    assertEquals(
      page.items.map((entry) => [entry.role, entry.text]),
      [
        ["user", "調べて"],
        ["assistant", "まず調べます。"],
        ["user", "詳しく"],
        ["assistant", "done"],
      ],
    );
    // The conversation's beginning is not behind the window, so the walk
    // ends here.
    assertEquals(page.older, null);
  } finally {
    await core.close();
  }
});

test("stella conversation: a long conversation pages back by entries", async () => {
  // The way back has to be measured in the same units as the page: a cursor
  // resolved against every row would land somewhere other than the entry it
  // names, and the reader would be handed a window that repeats or skips.
  const { faux, core, session } = await stellaConversation("Archivist");
  try {
    const responses = [];
    for (let i = 0; i < 3; i++) {
      responses.push(
        fauxAssistantMessage(
          [fauxToolCall("send_chat", { text: `message ${i}` }, `call-${i}`)],
          { stopReason: "toolUse" },
        ),
      );
      responses.push(fauxAssistantMessage("sent"));
    }
    faux.setResponses(responses);
    for (let i = 0; i < 3; i++) {
      await promptSession(core, session.id, `prompt ${i}`);
    }

    // Walk back the way a reader does: each page names the one before it,
    // and the pages together are the conversation, in order and without a
    // repeat or a skip. A turn holds three entries (the prompt, what was
    // sent, and the final reply), so a page of two cuts inside a turn.
    const collected: string[] = [];
    let older: string | null = null;
    for (let pages = 0; pages < 20; pages++) {
      const page: WindowPage<StellaEntry> =
        core.services.sessions.readStellaConversation(session.id, {
          limit: 2,
          ...(older === null ? {} : { older }),
        })!;
      assert(page.items.length <= 2, `page ${pages} exceeded its size`);
      collected.unshift(...page.items.map((entry) => entry.text));
      older = page.older;
      if (older === null) break;
    }
    // Read in entries, the walk ends exactly at the conversation's beginning.
    assertEquals(older, null);
    assertEquals(collected, [
      "prompt 0",
      "message 0",
      "sent",
      "prompt 1",
      "message 1",
      "sent",
      "prompt 2",
      "message 2",
      "sent",
    ]);
  } finally {
    await core.close();
  }
});

test("stella conversation: history_search reads the message after a prune", async () => {
  // A checkpoint replaces the span that held the call (whose arguments carry
  // the words), so the send_chat ROW is what keeps the message readable —
  // that is why prune keeps it.
  const { faux, core, session } = await stellaConversation("Scribe");
  try {
    faux.setResponses([
      fauxAssistantMessage(
        [
          fauxToolCall(
            "send_chat",
            {
              text: "見積もりは 42 万円です。",
            },
            "call-1",
          ),
        ],
        { stopReason: "toolUse" },
      ),
      fauxAssistantMessage("送りました。"),
    ]);
    await promptSession(core, session.id, "見積もりを出して");

    // A later search finds it (the same conversation, read back by words).
    faux.setResponses([
      fauxAssistantMessage(
        [fauxToolCall("history_search", { query: "見積もり" })],
        { stopReason: "toolUse" },
      ),
      fauxAssistantMessage("思い出しました。"),
    ]);
    await promptSession(core, session.id, "さっきの見積もりは？");
    const text = lastHistoryResult(core, session.id);
    assert(text.includes("見積もりは 42 万円です。"), text);
  } finally {
    await core.close();
  }
});

test("stella conversation: history_search never reads another agent's rows", async () => {
  const { faux, core, session: sessionA } = await stellaConversation("First");
  try {
    const second = await core.services.stellaAgents.createStellaAgent({
      name: "Second",
      role: "r",
    });
    const sessionB = await core.internals.getOrCreateStellaSession(second.id);

    // The word is said to the first agent only.
    faux.setResponses([fauxAssistantMessage("Noted.")]);
    await promptSession(core, sessionA.id, "The code word is pelican.");

    faux.setResponses([
      fauxAssistantMessage(
        [fauxToolCall("history_search", { query: "pelican" })],
        { stopReason: "toolUse" },
      ),
      fauxAssistantMessage("nothing found"),
    ]);
    await promptSession(core, sessionB.id, "Which code word did I give you?");

    // Each counterpart has their own history: mixing them would answer as
    // somebody else. The head line echoes the query, so the check is on the
    // found count and on the body the other conversation never had.
    const text = lastHistoryResult(core, sessionB.id);
    assert(text.includes("No message matching"), text);
    assert(!text.includes("The code word is pelican."), text);
  } finally {
    await core.close();
  }
});

test("stella conversation: identity is written into the prompt at generation", async () => {
  const { faux, core, agent, session } = await stellaConversation("Scribe");
  try {
    // A session that never wrote an identity opens without one.
    const opened = core.services.sessions.getAgent(session.id)!.agent.state
      .systemPrompt;
    assertEquals(opened.includes("<identity>"), false);

    // The agent writes about itself in one turn, through the same discoverable
    // path a real agent takes.
    faux.setResponses([
      fauxAssistantMessage(
        [fauxToolCall("tool_search", { query: "identity" })],
        { stopReason: "toolUse" },
      ),
      fauxAssistantMessage(
        [
          fauxToolCall("tool_call", {
            name: "identity",
            args: {
              action: "write",
              content: "I keep the project's notes and know where things are.",
            },
          }),
        ],
        { stopReason: "toolUse" },
      ),
      fauxAssistantMessage("Wrote it."),
    ]);
    await promptSession(core, session.id, "Write down what your job is.");
    assertEquals(
      core.services.stellaAgents
        .listStellaAgents()
        .find((a) => a.id === agent.id)?.identity,
      "I keep the project's notes and know where things are.",
    );

    // The prompt is the request's cached prefix, so the run that wrote the
    // text keeps the prompt it was given; a write never rewrites it.
    assertEquals(
      core.services.sessions.getAgent(session.id)!.agent.state.systemPrompt,
      opened,
    );

    // Reopening generates the prompt again, which is where the text enters.
    core.services.sessions.closeSession(session.id);
    core.services.sessions.openSession(session.id);
    const reopened = core.services.sessions.getAgent(session.id)!.agent.state
      .systemPrompt;
    assert(reopened.includes("<identity"), reopened);
    assert(reopened.includes("I keep the project's notes"), reopened);
  } finally {
    await core.close();
  }
});

test("stella prompt: the identity says what belongs there and when it was written", async () => {
  // The identity is a stable self-description, not a work log: progress
  // belongs in MEMORY.md, and the age of the text is visible so a line from
  // months ago is read as a claim rather than a fact.
  const { buildStellaSystemPrompt } = await import("./agent/system-prompt.ts");
  const prompt = buildStellaSystemPrompt({
    agent: {
      role: "r",
      identity: "I keep the notes.",
      identityUpdatedAt: new Date(2026, 10, 4, 12).getTime(),
    },
  });
  assert(prompt.includes('<identity written="2026-11-04">'), prompt);
  assert(
    prompt.includes("It is not a record of what you are doing now"),
    prompt,
  );
  assert(prompt.includes("progress, plans and dates"), prompt);
  assert(prompt.includes("claim to check, not a fact"), prompt);

  // A row without a recorded date keeps the text but invents no date.
  const undated = buildStellaSystemPrompt({
    agent: { role: "r", identity: "I keep the notes." },
  });
  assert(
    undated.includes("<identity>\nI keep the notes.\n</identity>"),
    undated,
  );
  assertEquals(undated.includes("written="), false);
});

test("stella conversation: a two-week-old identity is reviewed once", async () => {
  const { faux, core, agent, session } = await stellaConversation("Scribe");
  try {
    // The text predates this conversation. The row is written directly so
    // the test does not wait two weeks.
    core.db.db
      .prepare(
        "UPDATE stella_agents SET identity = ?, identity_updated_at = ? " +
          "WHERE id = ?",
      )
      .run(
        "I keep the notes.",
        Date.now() - 15 * 24 * 60 * 60 * 1000,
        agent.id,
      );

    faux.setResponses([fauxAssistantMessage("Noted.")]);
    await promptSession(core, session.id, "hello");

    const reviews = () =>
      core.services.sessions
        .getAgent(session.id)!
        .messages.filter(
          (message) =>
            message.role === "context" && message.provider === "identity",
        );
    assertEquals(reviews().length, 1);
    const review = reviews()[0]!;
    assert(review.role === "context");
    assert(review.body.includes("Your identity was written on"), review.body);
    assert(review.body.includes("Delete a line"), review.body);

    // The review is a context message, not a prompt edit: the cached
    // prefix is untouched, and the checklist stays in the transcript.
    const prompt = core.services.sessions.getAgent(session.id)!.agent.state
      .systemPrompt;
    assertEquals(prompt.includes("Delete a line"), false);

    // A second turn in the same week does not repeat it.
    faux.setResponses([fauxAssistantMessage("Still noted.")]);
    await promptSession(core, session.id, "again");
    assertEquals(reviews().length, 1);
  } finally {
    await core.close();
  }
});

test("stella conversation: a compaction regenerates the prompt", async () => {
  const { faux, core, agent, session } = await stellaConversation("Scribe", {
    models: [{ id: "faux", contextWindow: 4_000 }],
  });
  try {
    // The prompt was generated before the agent wrote anything.
    const before = core.services.sessions.getAgent(session.id)!.agent.state
      .systemPrompt;
    assertEquals(before.includes("I keep the project's notes"), false);

    // The stored row changes while the prompt is fixed.
    core.db.db
      .prepare("UPDATE stella_agents SET identity = ? WHERE id = ?")
      .run("I keep the project's notes.", agent.id);

    await recordTwoTurns(faux, core, session.id);
    // No compaction yet: the live prompt is still the one it opened with.
    assertEquals(
      core.services.sessions.getAgent(session.id)!.agent.state.systemPrompt,
      before,
    );

    // A compaction replaces the history behind the prompt. The prompt is
    // re-derived then, so the identity arrives at the point the cached
    // prefix is lost anyway.
    faux.setResponses([fauxAssistantMessage("## Now\n- kept the record")]);
    assert(
      (await core.services.sessions.compactSession(session.id)) !== undefined,
      "the history was not condensed",
    );
    const after = core.services.sessions.getAgent(session.id)!.agent.state
      .systemPrompt;
    assert(after.includes("I keep the project's notes"), after);
    assert(
      (
        core.services.sessions.getSession(session.id)?.systemPrompt ?? ""
      ).includes("I keep the project's notes"),
      "the regenerated prompt was not stored",
    );
  } finally {
    await core.close();
  }
});

test("stella conversation: each agent's identity is its own", async () => {
  const { faux, core, session: sessionA } = await stellaConversation("One");
  try {
    const second = await core.services.stellaAgents.createStellaAgent({
      name: "Two",
      role: "r",
    });
    const sessionB = await core.internals.getOrCreateStellaSession(second.id);

    faux.setResponses([
      fauxAssistantMessage(
        [fauxToolCall("tool_search", { query: "identity" })],
        { stopReason: "toolUse" },
      ),
      fauxAssistantMessage(
        [
          fauxToolCall("tool_call", {
            name: "identity",
            args: { action: "write", content: "I am the first." },
          }),
        ],
        { stopReason: "toolUse" },
      ),
      fauxAssistantMessage("done"),
    ]);
    await promptSession(core, sessionA.id, "Who are you?");

    // The other counterpart has written nothing: its own row stays empty,
    // and a prompt generated for it carries no identity.
    faux.setResponses([fauxAssistantMessage("hello")]);
    await promptSession(core, sessionB.id, "Who are you?");
    const stored = core.services.stellaAgents
      .listStellaAgents()
      .find((a) => a.id === second.id);
    assertEquals(stored?.identity, "");
    const prompt = core.services.sessions.getAgent(sessionB.id)!.agent.state
      .systemPrompt;
    assertEquals(prompt.includes("<identity>"), false);
  } finally {
    await core.close();
  }
});

test("stella agent: the user's identity edit is trimmed, limited and clearable", async () => {
  // The same rule the agent's own tool follows, reached from the row's menu:
  // the repository trims and checks the length, so the dialog cannot store a
  // note the tool would refuse.
  const core = await stellaCore(RUNNING);
  try {
    const agent = await core.services.stellaAgents.createStellaAgent({
      name: "Ledger",
      role: "r",
    });
    const saved = core.services.stellaAgents.setStellaAgentIdentity(
      agent.id,
      "  I keep the ledger and know where receipts go.  ",
    );
    assertEquals(
      saved.identity,
      "I keep the ledger and know where receipts go.",
    );
    // What the next generated prompt reads is the stored row, not the answer.
    assertEquals(
      core.services.stellaAgents.getStellaAgent(agent.id)?.identity,
      saved.identity,
    );

    // One character over the limit is refused, and the stored text stays: a
    // refused edit must not leave a half-written note behind.
    assertThrows(() =>
      core.services.stellaAgents.setStellaAgentIdentity(
        agent.id,
        "x".repeat(MAX_AGENT_IDENTITY_CHARS + 1),
      ),
    );
    assertEquals(
      core.services.stellaAgents.getStellaAgent(agent.id)?.identity,
      saved.identity,
    );

    // An agent that is gone is a refusal, never a write for nobody.
    assertThrows(
      () => core.services.stellaAgents.setStellaAgentIdentity("nope", "x"),
      CoreError,
    );

    // The empty string clears it: that is the dialog's "save an empty field".
    assertEquals(
      core.services.stellaAgents.setStellaAgentIdentity(agent.id, "").identity,
      "",
    );
  } finally {
    await core.close();
  }
});

/** The skills listing of the machine's directory, as `scanVmSkillsDir`
 * asks for it: one `podman exec` call whose script prints a marker line and
 * the SKILL.md body per skill. A stub answers that call without a container,
 * so the crossing (machine skills → session catalog) is testable here. */
function vmSkillsRunner(skills: Array<{ name: string; description: string }>) {
  const stdout = skills
    .map(
      (skill) =>
        `\n__SKILL__${skill.name}\n---\nname: ${skill.name}\n` +
        `description: ${skill.description}\n---\n\nBody.\n`,
    )
    .join("");
  return {
    run: (command: readonly string[]) => {
      // Only the skills listing answers with content: everything else (the
      // working folder's mkdir, the screen probes) is a no-op success.
      const listing = command.join(" ").includes(".agents/skills");
      return Promise.resolve({
        exitCode: 0,
        stdout: listing ? stdout : "",
        stderr: "",
        truncated: false,
        timedOut: false,
      });
    },
    runBytes: () =>
      Promise.resolve({
        exitCode: 0,
        stdout: new Uint8Array(),
        stderr: "",
        truncated: false,
        timedOut: false,
      }),
  };
}

test("stella conversation: a skill in the machine reaches the published catalog", async () => {
  const faux = fauxProvider();
  // The machine's own skills: they exist nowhere on this host, so a catalog
  // built from workspace folders could not list them. This is the gap the
  // provider seam closed.
  const core = forTestingCore(
    [faux.provider],
    () => ({}),
    vmSkillsRunner([
      {
        name: "vm-notes",
        description: "How notes are kept inside the machine.",
      },
    ]),
  );
  core.models.models.setProvider(faux.provider);
  await core.services.models.setProviderApiKey(faux.provider.id, "faux-key");
  core.services.stellaMachines.setStellaVm(fakeVmHost(RUNNING));
  try {
    const agent = await core.services.stellaAgents.createStellaAgent({
      name: "Keeper",
      role: "Keep notes.",
    });
    const session = await core.internals.getOrCreateStellaSession(agent.id);

    // The skill tool can load it...
    const skills = core.services.sessions.listStellaSkills(agent.id);
    assert(
      skills.some((skill) => skill.name === "vm-notes"),
      JSON.stringify(skills),
    );

    // ...and the catalog the model reads names it too.
    faux.setResponses([fauxAssistantMessage("Noted.")]);
    await promptSession(core, session.id, "What can you do?");
    const published = core.services.sessions
      .getAgent(session.id)!
      .messages.find(
        (message): message is Extract<AgentMessage, { role: "context" }> =>
          message.role === "context" && message.provider === "skills",
      );
    assert(published !== undefined, "the skill catalog must be published");
    if (published.role !== "context") throw new Error("unreachable");
    assert(
      published.body.includes(
        "vm-notes: How notes are kept inside the machine.",
      ),
      published.body,
    );
  } finally {
    await core.close();
  }
});

test("stella conversation: a sub-agent loads a skill from the machine", async () => {
  const faux = fauxProvider();
  const core = forTestingCore(
    [faux.provider],
    () => ({}),
    vmSkillsRunner([
      {
        name: "vm-notes",
        description: "How notes are kept inside the machine.",
      },
    ]),
  );
  core.models.models.setProvider(faux.provider);
  await core.services.models.setProviderApiKey(faux.provider.id, "faux-key");
  core.services.stellaMachines.setStellaVm(fakeVmHost(RUNNING));
  try {
    const agent = await core.services.stellaAgents.createStellaAgent({
      name: "Keeper",
      role: "Keep notes.",
    });
    const session = await core.internals.getOrCreateStellaSession(agent.id);
    const parent = core.services.sessions.getAgent(session.id)!;
    const taskTool = parent.agent.state.tools.find(
      (tool) => tool.name === "task",
    );
    assert(taskTool !== undefined, "the stella agent must have the task tool");

    // The sub-agent starts with the catalog as a context message, and the
    // catalog is the machine's: the skill the agent wrote is loadable, the
    // main-only guides (agent-create, ...) are not offered.
    faux.setResponses([
      (context) => {
        const text = JSON.stringify(context);
        assert(
          text.includes("vm-notes: How notes are kept inside the machine."),
          text,
        );
        assert(!text.includes("agent-create"), text);
        return fauxAssistantMessage([
          fauxText("Reading the machine's skill."),
          fauxToolCall("skill", { name: "vm-notes" }),
        ]);
      },
      (context) => {
        const text = JSON.stringify(context);
        assert(
          text.includes("Body."),
          `the skill body must reach the sub-agent: ${text}`,
        );
        return fauxAssistantMessage("Loaded vm-notes from the machine.");
      },
      // The completion notification is injected into the parent's idle
      // transcript, which starts a turn of its own.
      fauxAssistantMessage("Noted."),
    ]);
    await taskTool.execute(
      "task",
      {
        subagent_type: "general",
        description: "スキル確認",
        prompt: "Load vm-notes",
      },
      undefined,
    );
    const deadline = Date.now() + 15_000;
    while (
      core.services.sessions
        .getTasks(session.id)
        .every((task) => task.status !== "finished")
    ) {
      if (Date.now() > deadline) {
        throw new Error("timed out waiting for the sub-agent");
      }
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    assertEquals(
      core.services.sessions.getTasks(session.id)[0]?.text,
      "Loaded vm-notes from the machine.",
    );
  } finally {
    await core.close();
  }
});

test("stella conversation: two agents do not share their own skills", async () => {
  const faux = fauxProvider();
  // The machine answers per directory: each agent's own folder and the
  // machine-wide folder hold different lists, which is what makes a
  // per-agent catalog observable here.
  const byDir = new Map<string, Array<{ name: string; description: string }>>();
  const core = forTestingCore([faux.provider], () => ({}), {
    run: (command: readonly string[]) => {
      const stdout = command.join(" ").includes(".agents/skills")
        ? listingOf(byDir.get(command[command.length - 1] ?? "") ?? [])
        : "";
      return Promise.resolve({
        exitCode: 0,
        stdout,
        stderr: "",
        truncated: false,
        timedOut: false,
      });
    },
    runBytes: () =>
      Promise.resolve({
        exitCode: 0,
        stdout: new Uint8Array(),
        stderr: "",
        truncated: false,
        timedOut: false,
      }),
  });
  core.models.models.setProvider(faux.provider);
  await core.services.models.setProviderApiKey(faux.provider.id, "faux-key");
  core.services.stellaMachines.setStellaVm(fakeVmHost(RUNNING));
  try {
    const first = await core.services.stellaAgents.createStellaAgent({
      name: "First",
      role: "One.",
    });
    const second = await core.services.stellaAgents.createStellaAgent({
      name: "Second",
      role: "Two.",
    });
    byDir.set(`/home/agent/agents/${first.id}/.agents/skills`, [
      {
        name: "only-for-first",
        description: "First's own skill.",
      },
    ]);
    byDir.set("/home/agent/.agents/skills", [
      {
        name: "for-everyone",
        description: "The machine-wide skill.",
      },
    ]);

    const sessionA = await core.internals.getOrCreateStellaSession(first.id);
    await core.internals.getOrCreateStellaSession(second.id);

    const namesA = core.services.sessions
      .listStellaSkills(first.id)
      .map((s) => s.name);
    const namesB = core.services.sessions
      .listStellaSkills(second.id)
      .map((s) => s.name);
    // Each agent sees its own skill and the machine-wide one...
    assert(namesA.includes("only-for-first"), JSON.stringify(namesA));
    assert(namesA.includes("for-everyone"), JSON.stringify(namesA));
    assert(namesB.includes("for-everyone"), JSON.stringify(namesB));
    // ...and not the other agent's.
    assertEquals(
      namesB.includes("only-for-first"),
      false,
      JSON.stringify(namesB),
    );
    // The machine has file tools, so the guide that teaches writing a skill
    // is advertised (unlike a chat session, which cannot write one).
    assert(namesA.includes("skill-authoring"), JSON.stringify(namesA));

    // The catalog the model reads is the same per-agent list.
    faux.setResponses([fauxAssistantMessage("ok")]);
    await promptSession(core, sessionA.id, "what can you do?");
    const published = core.services.sessions
      .getAgent(sessionA.id)!
      .messages.find(
        (message): message is Extract<AgentMessage, { role: "context" }> =>
          message.role === "context" && message.provider === "skills",
      );
    assert(published !== undefined, "the skill catalog must be published");
    if (published.role !== "context") throw new Error("unreachable");
    assert(published.body.includes("only-for-first"), published.body);
    assert(published.body.includes("for-everyone"), published.body);
  } finally {
    await core.close();
  }
});

/** The listing of one skills folder as `scanVmSkillsDir` asks for it. */
function listingOf(
  skills: Array<{ name: string; description: string }>,
): string {
  return skills
    .map(
      (skill) =>
        `\n__SKILL__${skill.name}\n---\nname: ${skill.name}\n` +
        `description: ${skill.description}\n---\n\nBody.\n`,
    )
    .join("");
}

test("stella agents: an unnamed agent gets a free default name", async () => {
  const core = await stellaCore(RUNNING);
  try {
    // The user did not fill the form in. Creating must still work, and the
    // second unnamed agent must not be refused as "that name is taken" for a
    // name the user never wrote.
    const first = await core.services.stellaAgents.createStellaAgent({
      name: "",
      role: "",
    });
    assertEquals(first.name, DEFAULT_AGENT_NAME);
    assertEquals(first.role, "");

    const second = await core.services.stellaAgents.createStellaAgent({
      name: "   ",
      role: "",
    });
    assertEquals(second.name, `${DEFAULT_AGENT_NAME} 2`);

    // A name the user DID write keeps the duplicate rule.
    await core.services.stellaAgents.createStellaAgent({
      name: "Notes",
      role: "",
    });
    await assertRejects(
      () =>
        core.services.stellaAgents.createStellaAgent({
          name: "Notes",
          role: "",
        }),
      Error,
    );
    await assertRejects(
      () =>
        core.services.stellaAgents.createStellaAgent({
          name: "notes",
          role: "",
        }),
      Error,
    );
  } finally {
    await core.close();
  }
});

test("stella conversation: only stella sessions condense an idle history", async () => {
  // stella's conversation is the one that lives for weeks: it is reopened
  // after hours or days of silence, so the period is set there and nowhere
  // else (a working session the user closed is reopened on purpose, and the
  // pressure check covers it).
  const { core, session } = await stellaConversation("Idle");
  try {
    const agent = core.services.sessions.getAgent(session.id)!;
    assertEquals(agent.idleCompaction, {
      afterMs: 10 * 60 * 1000,
      minTokens: 50_000,
    });

    // Every other session keeps the pressure check alone.
    await withTempDir("lumisca-idle-", async (root) => {
      const workspace = await core.services.workspaces.create("ws", [root]);
      const plain = await core.services.sessions.createSession({
        workspaceId: workspace.id,
      });
      assertEquals(
        core.services.sessions.getAgent(plain.id)!.idleCompaction,
        null,
      );
    });
  } finally {
    await core.close();
  }
});

test("stella conversation: a compaction keeps the work rows by default", async () => {
  // The record of a conversation that lives for years is what the model was
  // sent and what it produced, not only what the conversation draws. Code
  // mode has always kept that; a stella conversation reduces it to markers
  // only when the user asks for the space back (STELLA_KEEP_FULL_LOG_KEY).
  const { faux, core, session } = await stellaConversation("Keeper", {
    models: [{ id: "faux", contextWindow: 4_000 }],
  });
  try {
    await recordTwoTurns(faux, core, session.id);
    // The checkpoint covers the work rows: this is where pruning would
    // replace them (see session/prune.ts).
    faux.setResponses([fauxAssistantMessage("## Now\n- kept the record")]);
    assert(
      (await core.services.sessions.compactSession(session.id)) !== undefined,
      "the history was not condensed",
    );
    assert(toolResultRows(core, session.id) > 0, "no tool row to keep");
    assertEquals(prunedRows(core, session.id), 0);

    // Turned off, the next open reduces what the checkpoint already covers.
    // The setting is read on every prune, so no rebuild is needed.
    core.settings.set(STELLA_KEEP_FULL_LOG_KEY, "0");
    await core.services.sessions.closeSession(session.id);
    core.services.sessions.openSession(session.id);
    assert(prunedRows(core, session.id) > 0, "the rows were not reduced");
  } finally {
    await core.close();
  }
});

test("stella conversation: a code-mode session never drops its rows", async () => {
  // The setting names stella's conversations. Code mode's work log IS a
  // surface, so its rows are what the reader studies after the fact (see
  // agent/factory.ts) — with the setting off, they still stay.
  const { core, session } = await stellaConversation("Prune");
  try {
    // The default keeps the record.
    assertStellaPrunes(core, session.id, false);
    // The predicate is a getter, so turning the setting off reaches the open
    // conversation without reopening it.
    core.settings.set(STELLA_KEEP_FULL_LOG_KEY, "0");
    assertStellaPrunes(core, session.id, true);

    await withTempDir("lumisca-prune-", async (root) => {
      const workspace = await core.services.workspaces.create("ws", [root]);
      const plain = await core.services.sessions.createSession({
        workspaceId: workspace.id,
      });
      assertStellaPrunes(core, plain.id, false);
    });
  } finally {
    await core.close();
  }
});

/** Assert whether the agent of `sessionId` reduces condensed rows. The
 * predicate is what the compaction hook consults; exercising it through a
 * run would test the compaction rather than the wiring. */
function assertStellaPrunes(
  core: LumiscaCore,
  sessionId: string,
  expected: boolean,
): void {
  const agent = core.services.sessions.getAgent(sessionId)! as unknown as {
    shouldPruneCondensed: () => boolean;
  };
  assertEquals(agent.shouldPruneCondensed(), expected);
}

/** Two turns long enough for a compaction to find a span worth summarizing,
 * the first of them with a tool call: what a reduction would eat. */
async function recordTwoTurns(
  faux: FauxProvider,
  core: LumiscaCore,
  sessionId: string,
): Promise<void> {
  faux.setResponses([
    fauxAssistantMessage(
      [fauxToolCall("history_search", { query: "keeper" }, "call-1")],
      { stopReason: "toolUse" },
    ),
    fauxAssistantMessage("Noted."),
  ]);
  await promptSession(core, sessionId, "a".repeat(3_000));
  faux.setResponses([fauxAssistantMessage("Understood.")]);
  await promptSession(core, sessionId, "b".repeat(3_000));
}

/** How many of the session's stored payloads hold a prune marker. */
function prunedRows(core: LumiscaCore, sessionId: string): number {
  const rows = core.db.db
    .prepare(
      "SELECT content FROM messages WHERE agent_id = (" +
        "SELECT id FROM agents WHERE session_id = ? AND kind = 'main')",
    )
    .all(sessionId) as { content: string }[];
  return rows.filter((row) => row.content.includes(PRUNED_MARKER)).length;
}

/** How many tool-result rows the session has. */
function toolResultRows(core: LumiscaCore, sessionId: string): number {
  const row = core.db.db
    .prepare(
      "SELECT COUNT(*) AS n FROM messages WHERE role = 'toolResult' AND " +
        "agent_id = (" +
        "SELECT id FROM agents WHERE session_id = ? AND kind = 'main')",
    )
    .get(sessionId) as { n: number };
  return Number(row.n);
}

test("stella agents: unread counts the agent's replies since the last read", async () => {
  const { faux, core, agent, session } = await stellaConversation("Unread");
  try {
    // The newly created agent starts with nothing unread.
    const rowOf = () =>
      core.services.stellaAgents
        .listStellaAgentSummaries()
        .find((item) => item.id === agent.id);
    assertEquals(rowOf()?.unread, 0);

    faux.setResponses([fauxAssistantMessage("one")]);
    await promptSession(core, session.id, "first");
    // The prompt is the user's own; only the agent's reply is unread.
    assertEquals(rowOf()?.unread, 1);

    faux.setResponses([fauxAssistantMessage("two")]);
    await promptSession(core, session.id, "second");
    const beforeRead = rowOf();
    assertEquals(beforeRead?.unread, 2);

    // Reading up to the newest entry clears every reply up to it.
    const newestAt = beforeRead!.preview!.at;
    assertEquals(core.services.stellaAgents.markRead(agent.id, newestAt), 0);
    assertEquals(rowOf()?.unread, 0);
    // The marker only moves forward: an older timestamp changes nothing.
    assertEquals(
      core.services.stellaAgents.markRead(agent.id, newestAt - 10_000),
      0,
    );

    await new Promise((done) => setTimeout(done, 3));
    faux.setResponses([fauxAssistantMessage("three")]);
    await promptSession(core, session.id, "third");
    assertEquals(rowOf()?.unread, 1);
  } finally {
    await core.close();
  }
});

test("stella agents: a row says what its conversation last said", async () => {
  const { faux, core, agent, session } = await stellaConversation("Aide");
  try {
    faux.setResponses([
      fauxAssistantMessage(
        [
          fauxToolCall(
            "send_chat",
            {
              text: "3件の不具合を直しました。",
            },
            "call-1",
          ),
        ],
        { stopReason: "toolUse" },
      ),
      fauxAssistantMessage(NO_RESPONSE),
    ]);
    await promptSession(core, session.id, "直して");

    const rows = core.services.stellaAgents.listStellaAgentSummaries();
    const row = rows.find((item) => item.id === agent.id);
    assert(row !== undefined, "the agent must be in the list");
    // The newest thing the conversation shows: what the agent SENT. The
    // second turn has nothing to add and says so with the sentinel, so it
    // does not become a preview of its own.
    assertEquals(row.preview, {
      kind: "text",
      text: "3件の不具合を直しました。",
      at: row.preview!.at,
    });
    // The time it carries is the message's, which is also what the list
    // orders by.
    assertEquals(row.preview!.at > 0, true);

    // An agent whose conversation was never opened says nothing: nothing has
    // been said in it, and a row must not invent a line.
    const quiet = await core.services.stellaAgents.createStellaAgent({
      name: "Quiet",
      role: "r",
    });
    const quietRow = core.services.stellaAgents
      .listStellaAgentSummaries()
      .find((item) => item.id === quiet.id);
    assertEquals(quietRow?.preview, null);
  } finally {
    await core.close();
  }
});

test("stella agents: the preview is the newest entry, not the newest row", async () => {
  // The newest rows are tool traffic and a silent turn — none of which the
  // conversation shows; the entry before them is what the sidebar must say.
  const { faux, core, agent, session } = await stellaConversation("Aide");
  try {
    faux.setResponses([
      fauxAssistantMessage(
        [fauxToolCall("send_chat", { text: "一行目" }, "call-1")],
        { stopReason: "toolUse" },
      ),
      fauxAssistantMessage(
        [fauxToolCall("bash", { command: "echo hi" }, "call-2")],
        { stopReason: "toolUse" },
      ),
      fauxAssistantMessage(NO_RESPONSE),
    ]);
    await promptSession(core, session.id, "やって");

    const row = core.services.stellaAgents
      .listStellaAgentSummaries()
      .find((item) => item.id === agent.id);
    assertEquals(row?.preview?.kind, "text");
    if (row?.preview?.kind !== "text") throw new Error("unreachable");
    assertEquals(row.preview.text, "一行目");
  } finally {
    await core.close();
  }
});

test("stella prompt: a conversation from an older release is re-derived", async () => {
  // A stella conversation lives for years, so its prompt cannot be a
  // creation-time snapshot: a release that changes buildStellaSystemPrompt
  // (or the agent's role, which is snapshot there) must reach the
  // conversation that already exists. The stored value is overwritten
  // directly, which is what an older build leaves behind.
  const { core, session } = await stellaConversation("Legacy");
  try {
    const current = core.services.sessions.getAgent(session.id)!.agent.state
      .systemPrompt;
    assert(current.includes("Your reply is the message"), current);

    core.services.sessions.closeSession(session.id);
    core.db.db
      .prepare("UPDATE sessions SET system_prompt = ? WHERE id = ?")
      .run("You talk with the user through send_chat.", session.id);

    await core.services.sessions.openSession(session.id);
    assertEquals(
      core.services.sessions.getAgent(session.id)!.agent.state.systemPrompt,
      current,
    );
  } finally {
    await core.close();
  }
});

test("stella prompt: the reply is the message, silence is asked for", async () => {
  // The rule the model has to follow. It is the opposite of the rule this
  // prompt used to carry: the agent's own text IS what the user reads, and a
  // run that wants to say nothing writes the sentinel. A forgotten decision
  // therefore produces a message rather than an unanswered question.
  const { buildStellaSystemPrompt } = await import("./agent/system-prompt.ts");
  const prompt = buildStellaSystemPrompt({ agent: { role: "調べもの" } });
  assert(prompt.includes("Your reply is the message"), prompt);
  assert(prompt.includes("replies with exactly NO_RESPONSE"), prompt);
  // …and the tool is described as the second channel, not the first.
  assert(prompt.includes("send_chat carries what a reply cannot"), prompt);
  // Several requests in one run each get an answer: earlier ones through
  // send_chat, the rest in the final reply.
  assert(prompt.includes("answer every one of them"), prompt);
  assert(prompt.includes("final reply answer the rest"), prompt);
});

test("stella prompt: text beside a tool call is not delivered", async () => {
  // A regression fixed here: the prompt said only that "your reply is the
  // message", so an agent that wrote "I sent the screenshot" next to a bash
  // call believed it had said so, and reported it as delivered hours later
  // when nothing had been sent. The rule the projection enforces has to be
  // in the prompt too, because the model cannot tell a dropped message from
  // a shown one any other way.
  const { buildStellaSystemPrompt } = await import("./agent/system-prompt.ts");
  const prompt = buildStellaSystemPrompt({ agent: { role: "調べもの" } });
  assert(prompt.includes("also calls a tool"), prompt);
  assert(prompt.includes("the user never sees it"), prompt);
  // A file is attached by the tool, not by writing it or naming it.
  assert(prompt.includes("send_chat's `paths`"), prompt);
  assert(prompt.includes("never tell the user a file was sent"), prompt);
});

test("stella prompt: MEMORY.md is where the agent keeps what it must remember", async () => {
  // Three rules in one paragraph, and all three are the user's: write down
  // what should outlive the run (without being asked), read what an earlier
  // run may have written, and keep the file short enough to search. The
  // prompt is the only place a convention about a FILE can be stated — no
  // tool description of `read` or `write` can say "keep your own notes here".
  const { buildStellaSystemPrompt } = await import("./agent/system-prompt.ts");
  const prompt = buildStellaSystemPrompt({
    agent: { role: "調べもの" },
    workdir: "/home/agent/agents/a1",
  });
  assert(prompt.includes(AGENT_MEMORY_FILE), prompt);
  assert(prompt.includes("without being asked"), prompt);
  assert(prompt.includes("search your memories before"), prompt);
  assert(prompt.includes("Do not edit MEMORY.md"), prompt);
});

test("stella routines: a run brings a stopped machine back", async () => {
  // A routine runs in a conversation that is already open, so no open path
  // asks whether the machine is up. When it died since (a crash, a stop from
  // outside), every tool of the run answered podman's "container state
  // improper" and the routine failed for a reason that had nothing to do with
  // what it was checking.
  const faux = fauxProvider();
  const core = forTestingCore([faux.provider], () => ({}), recordingRunner());
  core.models.models.setProvider(faux.provider);
  await core.services.models.setProviderApiKey(faux.provider.id, "faux-key");
  let state: VmStatus = RUNNING;
  let starts = 0;
  core.services.stellaMachines.setStellaVm(
    fakeStellaHost({
      statusFor: () => state,
      start: () => {
        starts += 1;
        state = RUNNING;
        return state;
      },
    }),
  );
  try {
    const agent = await core.services.stellaAgents.createStellaAgent({
      name: "Watcher",
      role: "Watches something.",
    });
    await core.internals.getOrCreateStellaSession(agent.id);
    // The machine stops while the conversation stays open.
    state = { state: "stopped", vncPort: null, reason: "" };
    faux.setResponses([fauxAssistantMessage("checked")]);
    const routine = core.routines.getRoutineRepo().create({
      agentId: agent.id,
      name: "Check",
      prompt: "check it",
      schedule: { kind: "every", minutes: 30 },
    });
    await core.routines.runNow(routine.id);
    assertEquals(starts, 1);
  } finally {
    await core.close();
  }
});

test("stella routines: a run after a restart still has its skill catalog", async () => {
  // The catalog is read when a conversation opens, and the cache lives in
  // the server process: a restarted server has none. A routine opens its
  // conversation with the synchronous `openSession`, which primes nothing,
  // so the first run after a restart told its agent "no skills are
  // available" — and nothing read them again while the conversation stayed
  // open, so a routine-only conversation stayed without skills for days.
  const faux = fauxProvider();
  const core = forTestingCore([faux.provider], () => ({}), recordingRunner());
  core.models.models.setProvider(faux.provider);
  await core.services.models.setProviderApiKey(faux.provider.id, "faux-key");
  core.services.stellaMachines.setStellaVm(fakeVmHost(RUNNING));
  try {
    const agent = await core.services.stellaAgents.createStellaAgent({
      name: "Watcher",
      role: "Watches something.",
    });
    const session = await core.internals.getOrCreateStellaSession(agent.id);
    faux.setResponses([fauxAssistantMessage("checked")]);
    const routine = core.routines.getRoutineRepo().create({
      agentId: agent.id,
      name: "Check",
      prompt: "check it",
      schedule: { kind: "every", minutes: 30 },
    });
    // One run while the process still holds the catalog it read on open:
    // this is the listing the conversation has been given.
    await core.routines.runNow(routine.id);

    // What a restart looks like from here: the machine is attached again and
    // the cached catalogs are gone, while the conversation stays as it was.
    core.services.stellaMachines.setStellaVm(fakeVmHost(RUNNING));
    faux.setResponses([fauxAssistantMessage("checked again")]);
    await core.routines.runNow(routine.id);

    const catalogs = core.services.sessions
      .readTranscript(session.id, {})!
      .items.filter(
        (message): message is Extract<AgentMessage, { role: "context" }> =>
          message.role === "context" && message.provider === "skills",
      );
    assert(catalogs.length > 0, "the run published no skill catalog");
    for (const catalog of catalogs) {
      assertEquals(catalog.title.startsWith("Skills (none"), false);
      assert(catalog.body.includes("<available_skills>"), catalog.body);
    }
  } finally {
    await core.close();
  }
});

/** A host that records which agents' machines it was asked to stop. */
function recordingVm(stopped: string[]): VmHost {
  return fakeStellaHost({
    vncPort: RUNNING.vncPort,
    stop: (agentId) => {
      stopped.push(agentId);
    },
  });
}

test("stella disabled: switching an agent off releases what it held", async () => {
  const stopped: string[] = [];
  const faux = fauxProvider();
  const core = forTestingCore([faux.provider], () => ({}), recordingRunner());
  try {
    core.models.models.setProvider(faux.provider);
    await core.services.models.setProviderApiKey(faux.provider.id, "faux-key");
    // The machine is the same stub, with the stop recorded: what a disable
    // does to the slot is the fact under test.
    core.services.stellaMachines.setStellaVm(recordingVm(stopped));

    const agent = await core.services.stellaAgents.createStellaAgent({
      name: "Aide",
      role: "r",
    });
    const session = await core.internals.getOrCreateStellaSession(agent.id);
    assert(core.services.sessions.getAgent(session.id) !== undefined);
    // The screen pane asks for the port; that is what claims a desktop slot.
    assertEquals(
      await core.services.stellaMachines.stellaVncPort(agent.id),
      RUNNING.vncPort,
    );

    // One turn, so the store has something the disabled view must still
    // serve.
    faux.setResponses([fauxAssistantMessage("Noted.")]);
    await promptSession(core, session.id, "The code word is pelican.");

    const updated = await core.services.stellaAgents.updateStellaAgent(
      agent.id,
      { enabled: false },
    );
    assertEquals(updated.disabledAt !== null, true);
    // The conversation is closed (a run in flight would have been aborted),
    // and its desktop slot went back.
    assertEquals(core.services.sessions.getAgent(session.id), undefined);
    assertEquals(stopped, [agent.id]);

    // Nothing may build it again: not the open endpoint, not a session open
    // (which is how a rewind and a routine reach it), and no setup turn.
    await assertRejects(
      () => core.internals.getOrCreateStellaSession(agent.id),
      CoreError,
      "disabled",
    );
    assertThrows(
      () => core.services.sessions.openSession(session.id),
      CoreError,
      "disabled",
    );
    assertEquals(core.services.stellaAgents.startOnboarding(agent.id), false);
    // Its screen is not offered either: asking would start the desktop this
    // state exists to release.
    assertEquals(
      await core.services.stellaMachines.stellaVncPort(agent.id),
      null,
    );

    // Its history is still there to read, straight from the store.
    const page = core.services.sessions.readStellaConversationFromStore(
      session.id,
      {},
    );
    assert(
      page.items.some((entry) => entry.text.includes("pelican")),
      JSON.stringify(page.items),
    );
    assert(
      page.items.some((entry) => entry.text.includes("Noted.")),
      JSON.stringify(page.items),
    );

    // Switching it back on does not open it eagerly; the next open does.
    const enabled = await core.services.stellaAgents.updateStellaAgent(
      agent.id,
      { enabled: true },
    );
    assertEquals(enabled.disabledAt, null);
    assertEquals(
      (await core.internals.getOrCreateStellaSession(agent.id)).id,
      session.id,
    );
    assert(core.services.sessions.getAgent(session.id) !== undefined);
  } finally {
    await core.close();
  }
});

/** A scripted machine runner backed by one map of files: it answers the
 * read and write commands VmFileBackend sends for MEMORY.md. */
function memoryFileRunner(files: Map<string, string>) {
  const decode = (bytes: Uint8Array): string =>
    Buffer.from(Buffer.from(bytes).toString("utf8"), "base64").toString("utf8");
  return {
    run: (
      command: readonly string[],
      options?: { stdin?: Uint8Array | AsyncIterable<Uint8Array> },
    ) => {
      const script =
        command.find(
          (arg) =>
            arg.includes("stat -c %s") ||
            arg.includes("%F|%s") ||
            arg.includes("base64 --decode"),
        ) ?? "";
      const filePath = command.find((arg) => arg.endsWith("MEMORY.md")) ?? "";
      if (script.includes("%F|%s")) {
        const text = files.get(filePath);
        return Promise.resolve({
          exitCode: 0,
          stdout:
            text === undefined
              ? ""
              : `regular file|${new TextEncoder().encode(text).length}`,
          stderr: "",
          truncated: false,
          timedOut: false,
        });
      }
      if (script.includes("stat -c %s")) {
        const path = filePath;
        const text = files.get(path);
        if (text === undefined) {
          return Promise.resolve({
            exitCode: 1,
            stdout: "",
            stderr: "missing",
            truncated: false,
            timedOut: false,
          });
        }
        const bytes = new TextEncoder().encode(text);
        return Promise.resolve({
          exitCode: 0,
          stdout: `${bytes.length}\n${Buffer.from(bytes).toString("base64")}`,
          stderr: "",
          truncated: false,
          timedOut: false,
        });
      }
      if (script.includes("base64 --decode")) {
        const path = filePath;
        const stdin = options?.stdin;
        if (stdin instanceof Uint8Array) files.set(path, decode(stdin));
        return Promise.resolve({
          exitCode: 0,
          stdout: "",
          stderr: "",
          truncated: false,
          timedOut: false,
        });
      }
      return Promise.resolve({
        exitCode: 0,
        stdout: "",
        stderr: "",
        truncated: false,
        timedOut: false,
      });
    },
    runBytes: () =>
      Promise.resolve({
        exitCode: 0,
        stdout: new Uint8Array(),
        stderr: "",
        truncated: false,
        timedOut: false,
      }),
  };
}

test("stella memory: a legacy MEMORY.md is imported and rewritten as the index", async () => {
  const faux = fauxProvider();
  const files = new Map<string, string>();
  const core = forTestingCore(
    [faux.provider],
    () => ({}),
    memoryFileRunner(files),
  );
  core.models.models.setProvider(faux.provider);
  await core.services.models.setProviderApiKey(faux.provider.id, "faux-key");
  core.services.stellaMachines.setStellaVm(fakeVmHost(RUNNING));
  try {
    files.set("/home/agent/agents/placeholder/MEMORY.md", "");
    const agent = await core.services.stellaAgents.createStellaAgent({
      name: "Memo",
      role: "r",
    });
    const path = vmMemoryPath(agent.id);
    files.set(path, "# 好み\n寿司が好き\n\n# 設定\nポートは 8080\n");
    // Opening the conversation imports the legacy notes and replaces the file
    // with the generated index.
    await core.internals.getOrCreateStellaSession(agent.id);
    const memories = core.memories.getRepo().list(agent.id, "active");
    assertEquals(memories.length, 2);
    assertEquals(
      memories.map((m) => m.source),
      ["import", "import"],
    );
    const index = files.get(path) ?? "";
    assert(index.includes("generated from the memory store"), index);
    assert(index.includes("] 好み"), index);
    assert(index.includes("] 設定"), index);
    assert(index.includes("寿司が好き") === false, index);
  } finally {
    await core.close();
  }
});

test("stella memory: a memory added to the store appears in MEMORY.md on the next open", async () => {
  const faux = fauxProvider();
  const files = new Map<string, string>();
  const core = forTestingCore(
    [faux.provider],
    () => ({}),
    memoryFileRunner(files),
  );
  core.models.models.setProvider(faux.provider);
  await core.services.models.setProviderApiKey(faux.provider.id, "faux-key");
  core.services.stellaMachines.setStellaVm(fakeVmHost(RUNNING));
  try {
    const agent = await core.services.stellaAgents.createStellaAgent({
      name: "Memo",
      role: "r",
    });
    core.memories.getRepo().add(
      agent.id,
      {
        description: "デプロイ手順",
        text: "master に push すると配信される",
      },
      1,
    );
    const session = await core.internals.getOrCreateStellaSession(agent.id);
    // The runtime of the open stella session carries the five memory tools.
    const runtime = core.internals.stellaRuntimeFor(session);
    assertEquals(runtime?.memoryTools.length, 5);
    const index = files.get(vmMemoryPath(agent.id)) ?? "";
    assert(index.includes("] デプロイ手順"), index);
  } finally {
    await core.close();
  }
});

test("stella memory: the memory tools are preloaded for the main agent", async () => {
  const { core, session } = await stellaConversation("Memorist");
  try {
    const preloaded = core.services.sessions.getAgent(session.id)!.toolNames;
    for (const name of [
      "memory_search",
      "memory_get",
      "memory_add",
      "memory_update",
      "memory_forget",
    ]) {
      assertEquals(preloaded.includes(name), true, name + " is not preloaded");
    }
  } finally {
    await core.close();
  }
});

test("stella agents: the primary is chosen, cleared, and lost when disabled", async () => {
  const { core, agent } = await stellaConversation("Aide");
  try {
    const other = await core.services.stellaAgents.createStellaAgent({
      name: "Other",
      role: "r",
    });
    const row = (id: string) =>
      core.services.stellaAgents
        .listStellaAgentSummaries()
        .find((item) => item.id === id);
    assertEquals(core.services.stellaAgents.primaryAgentId(), null);
    assertEquals(row(agent.id)?.isPrimary, false);

    core.services.stellaAgents.setPrimaryAgent(agent.id);
    assertEquals(core.services.stellaAgents.primaryAgentId(), agent.id);
    assertEquals(row(agent.id)?.isPrimary, true);
    assertEquals(row(other.id)?.isPrimary, false);

    core.services.stellaAgents.setPrimaryAgent(null);
    assertEquals(core.services.stellaAgents.primaryAgentId(), null);
    assertEquals(row(agent.id)?.isPrimary, false);

    core.services.stellaAgents.setPrimaryAgent(other.id);
    await core.services.stellaAgents.updateStellaAgent(other.id, {
      enabled: false,
    });
    assertEquals(core.services.stellaAgents.primaryAgentId(), null);
    assertThrows(
      () => core.services.stellaAgents.setPrimaryAgent(other.id),
      CoreError,
    );
  } finally {
    await core.close();
  }
});

test("agent messaging: the primary messages another agent through its tool and gets the reply", async () => {
  const {
    faux,
    core,
    agent: boss,
    session: bossSession,
  } = await stellaConversation("Boss");
  try {
    const helper = await core.services.stellaAgents.createStellaAgent({
      name: "Helper",
      role: "Helper",
    });
    core.services.stellaAgents.setPrimaryAgent(boss.id);
    const helperSession = await core.internals.getOrCreateStellaSession(
      helper.id,
    );
    const bossAgent = core.services.sessions.getAgent(bossSession.id)!;
    const helperAgent = core.services.sessions.getAgent(helperSession.id)!;
    assert(
      bossAgent.agent.state.tools.some((tool) => tool.name === "message_agent"),
      "the primary must have the messaging tool",
    );
    assert(
      !helperAgent.agent.state.tools.some(
        (tool) => tool.name === "message_agent",
      ),
      "a non-primary agent must not have the messaging tool",
    );

    const respond = (context: unknown) => {
      const text = JSON.stringify(context);
      if (text.includes("Reply from Helper")) {
        return fauxAssistantMessage("Boss got it.");
      }
      if (text.includes("Message from Boss")) {
        return fauxAssistantMessage("helper-result-42");
      }
      if (text.includes("Message sent to Helper")) {
        return fauxAssistantMessage("Asked Helper.");
      }
      return fauxAssistantMessage(
        [
          fauxText("Asking Helper."),
          fauxToolCall("message_agent", {
            to: "Helper",
            message: "do the job",
          }),
        ],
        { stopReason: "toolUse" },
      );
    };
    faux.setResponses(Array.from({ length: 10 }, () => respond));

    await promptSession(core, bossSession.id, "Ask Helper to do it");
    const deadline = Date.now() + 3000;
    while (Date.now() < deadline) {
      const messages = core.services.sessions.getAgent(
        bossSession.id,
      )!.messages;
      if (
        messages.some(
          (message) =>
            message.role === "assistant" &&
            message.content.some(
              (block) =>
                block.type === "text" && block.text.includes("Boss got it."),
            ),
        )
      ) {
        break;
      }
      await new Promise((resolve) => setTimeout(resolve, 10));
    }

    const bossMessages = core.services.sessions.getAgent(
      bossSession.id,
    )!.messages;
    const helperMessages = core.services.sessions.getAgent(
      helperSession.id,
    )!.messages;
    const incoming = helperMessages.find(
      (message) => message.role === "notification" && message.kind === "agent",
    );
    assert(incoming !== undefined, "the receiver must receive the message");
    if (incoming === undefined || incoming.role !== "notification") {
      throw new Error("unreachable");
    }
    assertEquals(incoming.body, "do the job");
    assertEquals(incoming.fromAgent, { id: boss.id, name: "Boss" });
    assert(
      helperMessages.some(
        (message) =>
          message.role === "assistant" &&
          message.content.some(
            (block) =>
              block.type === "text" && block.text.includes("helper-result-42"),
          ),
      ),
      "the receiver must answer",
    );
    const reply = bossMessages.find(
      (message) =>
        message.role === "notification" && message.kind === "agent_reply",
    );
    assert(reply !== undefined, "the primary must receive the reply");
    if (reply === undefined || reply.role !== "notification") {
      throw new Error("unreachable");
    }
    assertEquals(reply.body, "helper-result-42");
    assert(
      !bossMessages.some(
        (message) =>
          message.role === "notification" && message.kind === "agent",
      ),
      "the sender's conversation must not receive its own message",
    );

    const bossPage = core.services.sessions.readStellaConversation(
      bossSession.id,
      {},
    );
    assert(
      !bossPage!.items.some((entry) => entry.fromAgent !== undefined),
      "the primary's conversation must not show the exchange",
    );
    const helperPage = core.services.sessions.readStellaConversation(
      helperSession.id,
      {},
    );
    const fromBoss = helperPage!.items.find(
      (entry) => entry.fromAgent?.id === boss.id,
    );
    assert(fromBoss !== undefined, "the receiver's conversation must show it");
    assertEquals(fromBoss?.text, "do the job");
  } finally {
    await core.close();
  }
});
