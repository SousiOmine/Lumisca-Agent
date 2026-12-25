import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import * as fsp from "node:fs/promises";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { catalog } from "chibi-runtime";
import { CoreError } from "../errors.ts";
import { splitUtterances } from "./segment.ts";

/** The model chibi-runtime's catalog pins: the int8 chibi-asr (30 MB) at the
 * revision that release was checked with, with the file's size and hash. */
function catalogModel(): {
  repository: string;
  revision: string;
  file: string;
  size: number;
  sha256: string;
} {
  const entry = catalog.models.find((m) => m.name === "chibi-asr");
  const file = entry?.files.find((f) => f.type === (entry?.type ?? "int8"));
  if (!entry || entry.revision === null || !file) {
    throw new CoreError(
      "chibi-asr is not in chibi-runtime's catalog",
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

export interface ChibiRuntimeFiles {
  glue: string;
  wasm: string;
}

/** Locate chibi-asr's WebAssembly glue and binary: beside the compiled
 * server's executable when packaged, else in the chibi-runtime package in
 * node_modules. */
export function resolveChibiRuntime(
  execPath: string = process.execPath,
  metaUrl: string = import.meta.url,
): ChibiRuntimeFiles {
  const beside = dirname(execPath);
  const staged: ChibiRuntimeFiles = {
    glue: join(beside, CHIBI_STAGED_GLUE_FILE),
    wasm: join(beside, CHIBI_STAGED_WASM_FILE),
  };
  if (existsSync(staged.glue) && existsSync(staged.wasm)) return staged;
  try {
    const require = createRequire(metaUrl);
    const entry = require.resolve("chibi-runtime");
    const dir = join(dirname(entry), "..", "dist", "asr", "web", "simd");
    const installed: ChibiRuntimeFiles = {
      glue: join(dir, "chibi_asr.js"),
      wasm: join(dir, CHIBI_STAGED_WASM_FILE),
    };
    if (existsSync(installed.glue) && existsSync(installed.wasm)) {
      return installed;
    }
  } catch {
    // Fall through to the error that names what is missing.
  }
  throw new CoreError(
    "chibi-asr runtime files were not found; the server package is incomplete",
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

async function start(data) {
  const glue = await import(data.glueUrl);
  await glue.default({ module_or_path: data.wasm });
  const model = data.model;
  const pointer = glue.reserve(model.length);
  new Uint8Array(glue.wasm_memory().buffer, pointer, model.length).set(model);
  recognizer = glue.Recognizer.from_reserved();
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

/**
 * chibi-asr on the server: downloads the pinned 30 MB model once into
 * `dataDir`, loads it through chibi-runtime's WebAssembly module in a
 * worker, and recognizes 16 kHz Int16 samples a chunk at a time.
 *
 * One worker holds the model in its wasm memory and takes one job at a
 * time; transcribe serializes jobs so a second request waits for the first
 * rather than racing for the single Recognizer.
 */
export class ChibiAsr {
  private readonly dataDir: string;
  private readonly resolveRuntime: () => ChibiRuntimeFiles;
  private readonly fetchImpl: ChibiAsrFetch;
  private modelPromise: Promise<string> | undefined;
  private worker: Worker | undefined;
  private ready: Promise<void> | undefined;
  private pending = new Map<number, PendingJob>();
  private nextId = 0;
  private queue: Promise<unknown> = Promise.resolve();

  constructor(options: ChibiAsrOptions) {
    this.dataDir = options.dataDir;
    this.resolveRuntime = options.runtimeFiles ?? (() => resolveChibiRuntime());
    this.fetchImpl = options.fetch ?? ((url, init) => fetch(url, init));
  }

  /** Where the model file is kept (whether or not it is downloaded yet). */
  modelFilePath(): string {
    const model = catalogModel();
    return join(this.dataDir, "models", "chibi-asr", model.file);
  }

  /** Ensure the model file is on disk and matches the pinned size and hash.
   * Concurrent callers share one download. Resolves to its path. */
  ensureModel(): Promise<string> {
    if (this.modelPromise === undefined) {
      this.modelPromise = this.ensureModelOnce().catch((error: unknown) => {
        this.modelPromise = undefined;
        throw error;
      });
    }
    return this.modelPromise;
  }

  /** Transcribe one recording's 16 kHz samples and return the text. */
  transcribe(samples: Int16Array): Promise<string> {
    const chunks = splitUtterances(samples);
    if (chunks.length === 0) return Promise.resolve("");
    const run = this.queue.then(() => this.recognizeChunks(chunks));
    this.queue = run.then(
      () => undefined,
      () => undefined,
    );
    return run.then((texts) => texts.join("").trim());
  }

  /** Stop the worker (tests and shutdown). */
  close(): void {
    this.failAll(new Error("chibi-asr was closed"));
  }

  private async ensureModelOnce(): Promise<string> {
    const model = catalogModel();
    const path = this.modelFilePath();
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
        `Could not download the chibi-asr model: ${String(
          (error as Error)?.message ?? error,
        )}`,
        "unavailable",
      );
    }
    if (!response.ok) {
      throw new CoreError(
        `Could not download the chibi-asr model: HTTP ${response.status}`,
        "unavailable",
      );
    }
    const bytes = new Uint8Array(await response.arrayBuffer());
    if (bytes.length !== model.size) {
      throw new CoreError(
        `The chibi-asr model has ${bytes.length} bytes, expected ${model.size}`,
        "unavailable",
      );
    }
    const digest = createHash("sha256").update(bytes).digest("hex");
    if (digest !== model.sha256) {
      throw new CoreError(
        "The chibi-asr model failed its SHA-256 check",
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

  private ensureReady(): Promise<void> {
    if (this.ready !== undefined) return this.ready;
    const starting = this.startWorker().catch((error: unknown) => {
      this.failAll(error instanceof Error ? error : new Error(String(error)));
      throw error;
    });
    this.ready = starting;
    return starting;
  }

  private async startWorker(): Promise<void> {
    const runtime = this.resolveRuntime();
    const [wasm, modelFile] = await Promise.all([
      fsp.readFile(runtime.wasm),
      this.ensureModel(),
    ]);
    const model = new Uint8Array(await fsp.readFile(modelFile));
    const worker = new Worker(
      `data:text/javascript,${encodeURIComponent(WORKER_SOURCE)}`,
    );
    this.worker = worker;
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
        const job = this.pending.get(message.id);
        if (job === undefined) return;
        this.pending.delete(message.id);
        if (message.type === "result") job.resolve(message.texts);
        else job.reject(new Error(message.message));
      };
      worker.onerror = (event) => {
        const error = new Error(event.message || "chibi-asr worker failed");
        if (!settled) {
          settled = true;
          reject(error);
        }
        this.failAll(error);
      };
      worker.postMessage({
        type: "init",
        glueUrl: pathToFileURL(runtime.glue).href,
        wasm,
        model,
      });
    });
  }

  private async recognizeChunks(chunks: Int16Array[]): Promise<string[]> {
    await this.ensureReady();
    const worker = this.worker;
    if (worker === undefined) {
      throw new CoreError("chibi-asr worker is not running", "unavailable");
    }
    const id = this.nextId++;
    return new Promise<string[]>((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      worker.postMessage({ type: "recognize", id, chunks });
    });
  }

  private failAll(error: Error): void {
    for (const job of this.pending.values()) job.reject(error);
    this.pending.clear();
    this.worker?.terminate();
    this.worker = undefined;
    this.ready = undefined;
  }
}
