import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import * as fsp from "node:fs/promises";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { catalog } from "chibi-runtime";
import { CoreError } from "../errors.ts";
import { splitUtterances } from "./segment.ts";

/** The local speech models chibi-runtime runs: the original chibi-asr and
 * its successor chibi-asr-v2. */
export type ChibiAsrModelId = "chibi-asr" | "chibi-asr-v2";

const CHIBI_MODEL_IDS: readonly ChibiAsrModelId[] = [
  "chibi-asr",
  "chibi-asr-v2",
];

export function isChibiAsrModelId(value: string): value is ChibiAsrModelId {
  return (CHIBI_MODEL_IDS as readonly string[]).includes(value);
}

type ChibiEngineKind = "asr" | "asr-v2";

const MODEL_KIND: Readonly<Record<ChibiAsrModelId, ChibiEngineKind>> = {
  "chibi-asr": "asr",
  "chibi-asr-v2": "asr-v2",
};

/** The model chibi-runtime's catalog pins: the int8 file at the revision
 * that release was checked with, with the file's size and hash. */
function catalogModel(modelId: ChibiAsrModelId): {
  repository: string;
  revision: string;
  file: string;
  size: number;
  sha256: string;
} {
  const entry = catalog.models.find((m) => m.name === modelId);
  const file = entry?.files.find((f) => f.type === (entry?.type ?? "int8"));
  if (!entry || entry.revision === null || !file) {
    throw new CoreError(
      `${modelId} is not in chibi-runtime's catalog`,
      "unavailable",
    );
  }
  return {
    repository: entry.repository,
    revision: entry.revision,
    file: file.file,
    size: file.size,
    sha256: file.sha256,
  };
}

/** Names the runtime files carry beside the packaged server (the same
 * layout scripts/build-server.ts stages). */
export const CHIBI_STAGED_GLUE_FILE = "chibi_asr.js";
export const CHIBI_STAGED_WASM_FILE = "chibi_asr_bg.wasm";
export const CHIBI_V2_STAGED_GLUE_FILE = "chibi_asr_v2.js";
export const CHIBI_V2_STAGED_WASM_FILE = "chibi_asr_v2_bg.wasm";

/** The WebAssembly glue and binary of one chibi model. */
export interface ChibiModuleFiles {
  glue: string;
  wasm: string;
}

export interface ChibiRuntimeFiles {
  asr: ChibiModuleFiles;
  asrV2: ChibiModuleFiles;
}

function allExist(files: ChibiRuntimeFiles): boolean {
  return [
    files.asr.glue,
    files.asr.wasm,
    files.asrV2.glue,
    files.asrV2.wasm,
  ].every((path) => existsSync(path));
}

/** Locate the chibi models' WebAssembly glue and binaries: beside the
 * compiled server's executable when packaged, else in the chibi-runtime
 * package in node_modules. */
export function resolveChibiRuntime(
  execPath: string = process.execPath,
  metaUrl: string = import.meta.url,
): ChibiRuntimeFiles {
  const beside = dirname(execPath);
  const staged: ChibiRuntimeFiles = {
    asr: {
      glue: join(beside, CHIBI_STAGED_GLUE_FILE),
      wasm: join(beside, CHIBI_STAGED_WASM_FILE),
    },
    asrV2: {
      glue: join(beside, CHIBI_V2_STAGED_GLUE_FILE),
      wasm: join(beside, CHIBI_V2_STAGED_WASM_FILE),
    },
  };
  if (allExist(staged)) return staged;
  try {
    const require = createRequire(metaUrl);
    const entry = require.resolve("chibi-runtime");
    const root = join(dirname(entry), "..");
    const asrDir = join(root, "dist", "asr", "web", "simd");
    const v2Dir = join(root, "dist", "asr-v2", "web", "simd");
    const installed: ChibiRuntimeFiles = {
      asr: {
        glue: join(asrDir, "chibi_asr.js"),
        wasm: join(asrDir, CHIBI_STAGED_WASM_FILE),
      },
      asrV2: {
        glue: join(v2Dir, "chibi_asr_v2.js"),
        wasm: join(v2Dir, CHIBI_V2_STAGED_WASM_FILE),
      },
    };
    if (allExist(installed)) return installed;
  } catch {
    // Fall through to the error that names what is missing.
  }
  throw new CoreError(
    "chibi-runtime files were not found; the server package is incomplete",
    "unavailable",
  );
}

/** The worker source is inlined because a compiled Bun server embeds the
 * main script only: a worker started from a separate source file is looked
 * up on disk and not found (see scripts/build-server.ts). The glue and the
 * wasm travel as file URLs the worker imports. */
const WORKER_SOURCE = `
let started = null;
let recognizer = null;
let kind = "";

async function start(data) {
  const glue = await import(data.glueUrl);
  await glue.default({ module_or_path: data.wasm });
  const model = data.model;
  const pointer = glue.reserve(model.length);
  new Uint8Array(glue.wasm_memory().buffer, pointer, model.length).set(model);
  recognizer = glue.Recognizer.from_reserved();
  kind = data.kind;
}

self.onmessage = async (event) => {
  const message = event.data;
  try {
    if (message.type === "init") {
      if (started === null) started = start(message);
      await started;
      self.postMessage({ type: "ready" });
      return;
    }
    if (message.type === "recognize") {
      if (started === null) throw new Error("worker is not initialized");
      await started;
      const texts = message.chunks.map((chunk) => {
        if (kind === "asr-v2") {
          const samples = Float32Array.from(chunk, (s) => s / 32768);
          const result = JSON.parse(
            recognizer.recognize(samples, undefined, undefined, []),
          );
          return typeof result.text === "string" ? result.text : "";
        }
        const result = JSON.parse(recognizer.recognize(chunk));
        return typeof result.sel === "string" ? result.sel : "";
      });
      self.postMessage({ type: "result", id: message.id, texts });
    }
  } catch (error) {
    self.postMessage({
      type: message.type === "init" ? "init-error" : "error",
      id: message.id,
      message: String((error && error.message) || error),
    });
  }
};
`;

export type ChibiAsrFetch = (
  url: string,
  init?: RequestInit,
) => Promise<Response>;

export interface ChibiAsrOptions {
  /** Directory the model file is downloaded into and read from. */
  dataDir: string;
  /** Seams for tests: where the runtime files are, and the HTTP client. */
  runtimeFiles?: () => ChibiRuntimeFiles;
  fetch?: ChibiAsrFetch;
}

type PendingJob = {
  resolve: (texts: string[]) => void;
  reject: (error: Error) => void;
};

interface ChibiEngine {
  modelPromise?: Promise<string>;
  worker?: Worker;
  ready?: Promise<void>;
  pending: Map<number, PendingJob>;
}

/**
 * chibi-asr and chibi-asr-v2 on the server: download the pinned model file
 * once into `dataDir`, load it through chibi-runtime's WebAssembly module
 * in a worker, and recognize 16 kHz Int16 samples a chunk at a time.
 *
 * Each model has its own worker (its own wasm module and model file); one
 * worker takes one job at a time, and transcribe serializes jobs so a second
 * request waits for the first rather than racing for the single Recognizer.
 */
export class ChibiAsr {
  private readonly dataDir: string;
  private readonly resolveRuntime: () => ChibiRuntimeFiles;
  private readonly fetchImpl: ChibiAsrFetch;
  private readonly engines = new Map<ChibiAsrModelId, ChibiEngine>();
  private nextId = 0;
  private queue: Promise<unknown> = Promise.resolve();

  constructor(options: ChibiAsrOptions) {
    this.dataDir = options.dataDir;
    this.resolveRuntime = options.runtimeFiles ?? (() => resolveChibiRuntime());
    this.fetchImpl = options.fetch ?? ((url, init) => fetch(url, init));
  }

  private engineOf(modelId: ChibiAsrModelId): ChibiEngine {
    let engine = this.engines.get(modelId);
    if (engine === undefined) {
      engine = { pending: new Map() };
      this.engines.set(modelId, engine);
    }
    return engine;
  }

  /** Where the model file is kept (whether or not it is downloaded yet). */
  modelFilePath(modelId: ChibiAsrModelId = "chibi-asr"): string {
    const model = catalogModel(modelId);
    return join(this.dataDir, "models", modelId, model.file);
  }

  /** Ensure the model file is on disk and matches the pinned size and hash.
   * Concurrent callers share one download. Resolves to its path. */
  ensureModel(modelId: ChibiAsrModelId = "chibi-asr"): Promise<string> {
    const engine = this.engineOf(modelId);
    if (engine.modelPromise === undefined) {
      engine.modelPromise = this.ensureModelOnce(modelId).catch(
        (error: unknown) => {
          engine.modelPromise = undefined;
          throw error;
        },
      );
    }
    return engine.modelPromise;
  }

  /** Transcribe one recording's 16 kHz samples and return the text. */
  async transcribe(
    samples: Int16Array,
    modelId = "chibi-asr",
  ): Promise<string> {
    if (!isChibiAsrModelId(modelId)) {
      throw new CoreError(
        `Unknown local speech-to-text model: ${modelId}`,
        "invalid",
      );
    }
    const chunks = splitUtterances(samples);
    if (chunks.length === 0) return Promise.resolve("");
    const run = this.queue.then(() => this.recognizeChunks(chunks, modelId));
    this.queue = run.then(
      () => undefined,
      () => undefined,
    );
    return run.then((texts) => texts.join("").trim());
  }

  /** Stop the workers (tests and shutdown). */
  close(): void {
    for (const engine of this.engines.values()) {
      this.failEngine(engine, new Error("chibi-asr was closed"));
    }
  }

  private async ensureModelOnce(modelId: ChibiAsrModelId): Promise<string> {
    const model = catalogModel(modelId);
    const path = this.modelFilePath(modelId);
    const cached = await this.readVerified(path, model);
    if (cached !== undefined) return path;
    const url =
      `https://huggingface.co/${model.repository}/resolve/` +
      `${model.revision}/${model.file}`;
    let response: Response;
    try {
      response = await this.fetchImpl(url);
    } catch (error) {
      throw new CoreError(
        `Could not download the ${modelId} model: ${String(
          (error as Error)?.message ?? error,
        )}`,
        "unavailable",
      );
    }
    if (!response.ok) {
      throw new CoreError(
        `Could not download the ${modelId} model: HTTP ${response.status}`,
        "unavailable",
      );
    }
    const bytes = new Uint8Array(await response.arrayBuffer());
    if (bytes.length !== model.size) {
      throw new CoreError(
        `The ${modelId} model has ${bytes.length} bytes, expected ${model.size}`,
        "unavailable",
      );
    }
    const digest = createHash("sha256").update(bytes).digest("hex");
    if (digest !== model.sha256) {
      throw new CoreError(
        `The ${modelId} model failed its SHA-256 check`,
        "unavailable",
      );
    }
    await fsp.mkdir(dirname(path), { recursive: true });
    const part = `${path}.part`;
    await fsp.writeFile(part, bytes);
    await fsp.rename(part, path);
    return path;
  }

  private async readVerified(
    path: string,
    model: { size: number; sha256: string },
  ): Promise<Uint8Array | undefined> {
    let bytes: Uint8Array;
    try {
      bytes = new Uint8Array(await fsp.readFile(path));
    } catch {
      return undefined;
    }
    if (bytes.length !== model.size) return undefined;
    const digest = createHash("sha256").update(bytes).digest("hex");
    return digest === model.sha256 ? bytes : undefined;
  }

  private ensureReady(modelId: ChibiAsrModelId): Promise<void> {
    const engine = this.engineOf(modelId);
    if (engine.ready !== undefined) return engine.ready;
    const starting = this.startWorker(modelId).catch((error: unknown) => {
      this.failEngine(
        engine,
        error instanceof Error ? error : new Error(String(error)),
      );
      throw error;
    });
    engine.ready = starting;
    return starting;
  }

  private async startWorker(modelId: ChibiAsrModelId): Promise<void> {
    const runtime = this.resolveRuntime();
    const files = modelId === "chibi-asr-v2" ? runtime.asrV2 : runtime.asr;
    const [wasm, modelFile] = await Promise.all([
      fsp.readFile(files.wasm),
      this.ensureModel(modelId),
    ]);
    const model = new Uint8Array(await fsp.readFile(modelFile));
    const worker = new Worker(
      `data:text/javascript,${encodeURIComponent(WORKER_SOURCE)}`,
    );
    const engine = this.engineOf(modelId);
    engine.worker = worker;
    await new Promise<void>((resolve, reject) => {
      let settled = false;
      worker.onmessage = (event: MessageEvent) => {
        const message = event.data as
          | { type: "ready" }
          | { type: "init-error"; message: string }
          | { type: "result"; id: number; texts: string[] }
          | { type: "error"; id: number; message: string };
        if (message.type === "ready") {
          settled = true;
          resolve();
          return;
        }
        if (message.type === "init-error") {
          if (!settled) {
            settled = true;
            reject(new Error(message.message));
          }
          return;
        }
        const job = engine.pending.get(message.id);
        if (job === undefined) return;
        engine.pending.delete(message.id);
        if (message.type === "result") job.resolve(message.texts);
        else job.reject(new Error(message.message));
      };
      worker.onerror = (event) => {
        const error = new Error(event.message || "chibi-asr worker failed");
        if (!settled) {
          settled = true;
          reject(error);
        }
        this.failEngine(engine, error);
      };
      worker.postMessage({
        type: "init",
        glueUrl: pathToFileURL(files.glue).href,
        wasm,
        model,
        kind: MODEL_KIND[modelId],
      });
    });
  }

  private async recognizeChunks(
    chunks: Int16Array[],
    modelId: ChibiAsrModelId,
  ): Promise<string[]> {
    await this.ensureReady(modelId);
    const engine = this.engineOf(modelId);
    const worker = engine.worker;
    if (worker === undefined) {
      throw new CoreError("chibi-asr worker is not running", "unavailable");
    }
    const id = this.nextId++;
    return new Promise<string[]>((resolve, reject) => {
      engine.pending.set(id, { resolve, reject });
      worker.postMessage({ type: "recognize", id, chunks });
    });
  }

  private failEngine(engine: ChibiEngine, error: Error): void {
    for (const job of engine.pending.values()) job.reject(error);
    engine.pending.clear();
    engine.worker?.terminate();
    engine.worker = undefined;
    engine.ready = undefined;
  }
}
