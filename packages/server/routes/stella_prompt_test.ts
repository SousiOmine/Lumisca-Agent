import { test } from "bun:test";
import type { PromptFileRef, ReplyReference, ReplyTarget } from "@lumisca/core";
/**
 * The conversation's prompt takes the same attachments code mode's prompt
 * does, and puts them where the agent can reach them.
 *
 * The shape this pins: a prompt's pictures and files travel ONE way — written
 * into the machine and recorded as references on the message — rather than as
 * byte blocks in the message. A picture kept as a block would sit in the
 * database for the life of the conversation, and a conversation lives for
 * years (see ai/types.ts UserMessage.files).
 */
import { assertEquals } from "@std/assert";
import type { StellaApi } from "../contracts/stella.ts";
import type { PromptUploadSink } from "./prompt-uploads.ts";
import { stellaRoutes } from "./stella.ts";
import { stellaApiStub } from "./test-stubs.ts";
import { jsonError } from "./util.ts";

interface Received {
  texts: string[];
  images: unknown[];
  uploads: { name: string; bytes: Uint8Array }[][];
  saved: PromptFileRef[];
  /** What the route asked for, in order: the plan, the run, then what the
   * preparation does (the machine, the uploads). */
  order: string[];
  /** The preparation the route handed to startPrompt, run after the
   * message is announced. */
  prepares: Array<() => Promise<void>>;
  /** The release the route handed to startPrompt for dropped deliveries. */
  abandons: Array<() => void>;
  /** How often the plan's own abandon ran. */
  abandoned: number;
  /** When true, waking the machine fails. */
  readyFails: boolean;
  /** When true, startPrompt refuses like a session that is not open. */
  startPromptFails: boolean;
  /** The reference the route resolved, and what the core answered. */
  replyRefs: ReplyReference[];
  resolvedReply: { replyTo: ReplyTarget; notice: string } | undefined;
  notices: (string | undefined)[];
  replyTargets: (ReplyTarget | undefined)[];
}

/** The slice of the core the prompt route touches, recording what it gets. */
function fakeCore(received: Received): StellaApi {
  return stellaApiStub({
    getStellaAgent: () => ({
      id: "a1",
      name: "Aide",
      role: "",
      identity: "",
      identityUpdatedAt: null,
      icon: "",
      model: null,
      onboardedAt: null,
      disabledAt: null,
      createdAt: 0,
      updatedAt: 0,
    }),
    findStellaSession: () => ({
      id: "s1",
      mainAgentId: "a1",
      workspaceId: "w1",
      name: "Aide",
      modelProvider: "faux",
      modelId: "faux-1",
      thinkingLevel: "off",
      stella: true,
      personaId: "a1",
      createdAt: 0,
      updatedAt: 0,
    }),
    // Sending asks first: a conversation that is already open never passes
    // through the open endpoint again, so nothing else would notice a machine
    // that stopped since.
    ensureStellaReady: () => {
      received.order.push("ready");
      return received.readyFails
        ? Promise.reject(new Error("machine did not start"))
        : Promise.resolve();
    },
    // The catalog is read after the wake: a sleeping machine is not read, so
    // a run that woke one would start without its skills.
    ensureStellaSkills: () => {
      received.order.push("skills");
      return Promise.resolve();
    },
    resolveStellaReply: (_sessionId: string, reference: ReplyReference) => {
      received.replyRefs.push(reference);
      return received.resolvedReply;
    },
    planPromptImages: (
      _sessionId: string,
      uploads: readonly { name: string; bytes: Uint8Array }[],
    ) => {
      received.order.push("plan");
      received.uploads.push(
        uploads.map((file) => ({
          name: file.name,
          bytes: file.bytes,
        })),
      );
      return {
        refs: uploads.map((file, index) => ({
          name: file.name,
          path: `/home/agent/agents/a1/uploads/1-ab/0${index}-${file.name}`,
          size: file.bytes.length,
          ref: `uploads/1-ab/0${index}-${file.name}`,
          image: true,
        })),
        write: async () => {
          received.order.push("upload");
        },
        abandon: () => {
          received.abandoned += 1;
        },
      };
    },
    startPrompt: (
      _sessionId: string,
      text: string,
      images?: unknown,
      _mode?: unknown,
      files?: PromptFileRef[],
      prepare?: () => Promise<void>,
      abandon?: () => void,
      modelOnly?: string,
      replyTo?: ReplyTarget,
    ) => {
      if (received.startPromptFails) {
        throw new Error("Session is not open: s1");
      }
      received.order.push("prompt");
      received.texts.push(text);
      received.images.push(images);
      if (files !== undefined) received.saved = files;
      if (prepare !== undefined) received.prepares.push(prepare);
      if (abandon !== undefined) received.abandons.push(abandon);
      received.notices.push(modelOnly);
      received.replyTargets.push(replyTo);
    },
  });
}

function setup(uploads?: PromptUploadSink): {
  app: ReturnType<typeof stellaRoutes>;
  received: Received;
} {
  const received: Received = {
    texts: [],
    images: [],
    uploads: [],
    saved: [],
    order: [],
    prepares: [],
    abandons: [],
    abandoned: 0,
    readyFails: false,
    startPromptFails: false,
    replyRefs: [],
    resolvedReply: undefined,
    notices: [],
    replyTargets: [],
  };
  const app =
    uploads === undefined
      ? stellaRoutes(fakeCore(received))
      : stellaRoutes(fakeCore(received), uploads);
  // The same error table the app mounts (app.ts's onError): a route mounted
  // on its own would answer Hono's default 500 for an AppError.
  app.onError((error, c) => jsonError(c, error));
  return { app, received };
}
test("stella prompt: a picture is written into the machine, not the message", async () => {
  const { app, received } = setup();
  const response = await app.request("/stella/conversations/a1/prompt", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      text: "これを見て",
      images: [{ data: "aGVsbG8=", mimeType: "image/png" }],
    }),
  });
  assertEquals(response.status, 200);
  assertEquals(received.texts, ["これを見て"]);
  // No content blocks on the message: the prompt carries references.
  assertEquals(received.images, [undefined]);
  assertEquals(received.uploads.length, 1);
  assertEquals(received.uploads[0]![0]!.name, "image-1.png");
  assertEquals(received.saved[0]!.ref, "uploads/1-ab/00-image-1.png");
});

test("stella prompt: the message is announced before the machine is prepared", async () => {
  // The prompt reaches the screen as soon as the route accepts it: waking
  // the machine, reading its skill catalog and writing the pictures are the
  // run's preparation, awaited after the announcement (see
  // SessionRuns.runPrompt). The machine is stopped or crashes while the
  // conversation is open, and nothing else on this path would start it
  // again (see ARCHITECTURE.md): every tool would answer podman's
  // "container state improper".
  const { app, received } = setup();
  const response = await app.request("/stella/conversations/a1/prompt", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      text: "これを見て",
      images: [{ data: "aGVsbG8=", mimeType: "image/png" }],
    }),
  });
  assertEquals(response.status, 200);
  assertEquals(received.order, ["plan", "prompt"]);
  await received.prepares[0]!();
  assertEquals(received.order, ["plan", "prompt", "ready", "skills", "upload"]);
  assertEquals(received.abandoned, 0);
  assertEquals(received.abandons.length, 1);
});

test("stella prompt: the route hands startPrompt a release for the pictures", async () => {
  // The message is announced before the machine is prepared, so its
  // thumbnail is read while the preparation runs. A preparation that fails,
  // a rewind, or a closed session must release that read rather than leave
  // it waiting forever: startPrompt receives the release beside the
  // preparation and calls it on those paths.
  const { app, received } = setup();
  const response = await app.request("/stella/conversations/a1/prompt", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      text: "これを見て",
      images: [{ data: "aGVsbG8=", mimeType: "image/png" }],
    }),
  });
  assertEquals(response.status, 200);
  received.abandons[0]!();
  assertEquals(received.abandoned, 1);
});

test("stella prompt: a refused start releases the planned pictures", async () => {
  // startPrompt can refuse synchronously (the session is not open) after
  // the pictures were planned: nothing else would release their readers.
  const { app, received } = setup();
  received.startPromptFails = true;
  const response = await app.request("/stella/conversations/a1/prompt", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      text: "これを見て",
      images: [{ data: "aGVsbG8=", mimeType: "image/png" }],
    }),
  });
  assertEquals(response.status, 500);
  assertEquals(received.abandoned, 1);
});

test("stella prompt: an image with no text is a prompt", async () => {
  const { app, received } = setup();
  const response = await app.request("/stella/conversations/a1/prompt", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      text: "",
      images: [{ data: "aGVsbG8=", mimeType: "image/png" }],
    }),
  });
  assertEquals(response.status, 200);
  assertEquals(received.texts, [""]);
  assertEquals(received.uploads.length, 1);
});

test("stella prompt: an unsupported picture type is refused by name", async () => {
  const { app } = setup();
  // A prompt's pictures are drawn back by their extension, so the type has to
  // be one the conversation can show. Refusing here says which one it was
  // instead of storing a file the UI cannot draw.
  const response = await app.request("/stella/conversations/a1/prompt", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      text: "これを見て",
      images: [{ data: "aGVsbG8=", mimeType: "image/tiff" }],
    }),
  });
  assertEquals(response.status, 400);
});

test("stella prompt: uploaded files are resolved to their machine paths", async () => {
  const released: string[][] = [];
  const { app, received } = setup({
    resolve: (_agentId, ids) =>
      ids.map((id) => ({
        name: `${id}.log`,
        path: `/home/agent/agents/a1/uploads/2-cd/01-${id}.log`,
        size: 10,
        ref: `uploads/2-cd/01-${id}.log`,
        image: false,
      })),
    release: (ids) => released.push([...ids]),
  });
  const response = await app.request("/stella/conversations/a1/prompt", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ text: "このログを見て", uploads: ["u1"] }),
  });
  assertEquals(response.status, 200);
  assertEquals(
    received.saved.map((file) => file.ref),
    ["uploads/2-cd/01-u1.log"],
  );
  // No picture took the byte path: the file was already in the machine.
  assertEquals(received.uploads, []);
  assertEquals(released, [["u1"]]);
  assertEquals(received.order, ["prompt"]);
  await received.prepares[0]!();
  assertEquals(received.order, ["prompt", "ready", "skills"]);
});

test("stella prompt: an upload id without a store is a 409", async () => {
  const { app } = setup();
  const response = await app.request("/stella/conversations/a1/prompt", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ text: "x", uploads: ["u1"] }),
  });
  assertEquals(response.status, 409);
});

test("stella prompt: text alone needs no upload", async () => {
  const { app, received } = setup();
  const response = await app.request("/stella/conversations/a1/prompt", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ text: "こんにちは" }),
  });
  assertEquals(response.status, 200);
  assertEquals(received.texts, ["こんにちは"]);
  assertEquals(received.images, [undefined]);
  assertEquals(received.uploads, []);
});

test("stella prompt: the file notice is for the model, not the screen", async () => {
  // The route hands the core the user's own words: the notice naming the
  // files is added to the message's modelContent (see session-agent's
  // buildUserMessage), so the conversation draws the sentence the user wrote
  // instead of a paragraph addressed to the model.
  const { app, received } = setup({
    resolve: () => [
      {
        name: "run.log",
        path: "/home/agent/agents/a1/uploads/1-ab/01-run.log",
        size: 5,
        ref: "uploads/1-ab/01-run.log",
        image: false,
      },
    ],
    release: () => {},
  });
  const response = await app.request("/stella/conversations/a1/prompt", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ text: "このログを見て", uploads: ["u1"] }),
  });
  assertEquals(response.status, 200);
  assertEquals(received.texts, ["このログを見て"]);
  assertEquals(received.saved.length, 1);
  assertEquals(received.saved[0]!.name, "run.log");
});

test("stella prompt: a reply resolves the target and passes its notice to the model", async () => {
  const { app, received } = setup();
  const target: ReplyTarget = {
    role: "assistant",
    timestamp: 1700000000000,
    text: "元の返事",
  };
  received.resolvedReply = { replyTo: target, notice: "[Replying to]\n..." };
  const response = await app.request("/stella/conversations/a1/prompt", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      text: "それについて",
      replyTo: {
        role: "assistant",
        timestamp: 1700000000000,
        text: "元の返事",
      },
    }),
  });
  assertEquals(response.status, 200);
  assertEquals(received.replyRefs, [
    { role: "assistant", timestamp: 1700000000000, text: "元の返事" },
  ]);
  assertEquals(received.notices, ["[Replying to]\n..."]);
  assertEquals(received.replyTargets, [target]);
});

test("stella prompt: a reply to a message that is gone is refused before sending", async () => {
  const { app, received } = setup();
  received.resolvedReply = undefined;
  const response = await app.request("/stella/conversations/a1/prompt", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      text: "それについて",
      replyTo: { role: "user", timestamp: 1700000000000 },
    }),
  });
  assertEquals(response.status, 400);
  assertEquals(received.texts, []);
  assertEquals(received.order, []);
});
