import { test } from "bun:test";
import {
  fauxAssistantMessage,
  fauxProvider,
  forTestingCore,
} from "@lumisca/core";
import { bytesToBase64 } from "@lumisca/core/base64";
import { fakeStellaHost, MINI_PNG } from "@lumisca/core/test-utils";
import { assert, assertEquals } from "@std/assert";
import { startServer } from "./app.ts";
import { json } from "./test-utils.ts";

/** An exec seam that records every command and answers success. */
function recordingRunner() {
  const calls: string[][] = [];
  const ok = () => ({
    exitCode: 0,
    stdout: "",
    stderr: "",
    truncated: false,
    timedOut: false,
  });
  return {
    calls,
    run: (command: readonly string[]) => {
      calls.push([...command]);
      return Promise.resolve(ok());
    },
    runBytes: () =>
      Promise.resolve({
        ...ok(),
        stdout: new Uint8Array(),
      }),
  };
}

test("stella prompt API: a sent picture is written into the machine before the run", async () => {
  // The route announces the message first and leaves the machine's
  // preparation to the prepare callback. The app's wiring has to pass that
  // callback through: when it was dropped, the picture was never written,
  // the thumbnail answered 404 and the agent was told about a path that did
  // not exist.
  const faux = fauxProvider();
  const runner = recordingRunner();
  const core = forTestingCore([faux.provider], () => ({}), runner);
  await core.services.models.setProviderApiKey(faux.provider.id, "faux-key");
  core.services.stellaMachines.setStellaVm(fakeStellaHost({ vncPort: null }));
  const agent = await core.services.stellaAgents.createStellaAgent({
    name: "Aide",
    role: "r",
  });
  const session = await core.internals.getOrCreateStellaSession(agent.id);
  const server = startServer(core, 0);
  const base = `http://127.0.0.1:${server.addr.port}`;
  try {
    const prefix = `/home/agent/agents/${agent.id}/uploads/`;
    const wrote = () =>
      runner.calls.some(
        (command) =>
          command.includes('cat > "$1"') &&
          command.some((part) => part.startsWith(prefix)),
      );
    let sent: unknown;
    let writtenBeforeModel = false;
    faux.setResponses([
      (context) => {
        sent = context.messages;
        writtenBeforeModel = wrote();
        return fauxAssistantMessage("見ました。");
      },
    ]);
    const ended = new Promise<void>((resolve) => {
      const unsubscribe = core.subscribe((event) => {
        if (event.type === "agent_end" && event.sessionId === session.id) {
          unsubscribe();
          resolve();
        }
      });
    });
    const response = await json(
      base,
      `/api/stella/conversations/${agent.id}/prompt`,
      {
        method: "POST",
        body: JSON.stringify({
          text: "これを見て",
          images: [{ data: bytesToBase64(MINI_PNG), mimeType: "image/png" }],
        }),
      },
    );
    assertEquals(response.status, 200);
    await ended;

    assert(
      writtenBeforeModel,
      `the picture was not written before the model call: ${JSON.stringify(runner.calls)}`,
    );

    const text = JSON.stringify(sent);
    assert(text.includes("[Attached files]"), text);
    assert(text.includes(prefix), text);
  } finally {
    server.shutdown();
    await core.close();
  }
});
