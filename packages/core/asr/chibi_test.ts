import { test } from "bun:test";
import { assert, assertEquals, assertRejects } from "@std/assert";
import { CoreError } from "../errors.ts";
import {
  CHIBI_STAGED_GLUE_FILE,
  CHIBI_STAGED_WASM_FILE,
  CHIBI_V2_STAGED_GLUE_FILE,
  CHIBI_V2_STAGED_WASM_FILE,
  ChibiAsr,
  isChibiAsrModelId,
  resolveChibiRuntime,
} from "./chibi.ts";

test("chibi runtime: the installed package holds both models' modules", () => {
  const files = resolveChibiRuntime();
  assert(files.asr.wasm.endsWith(CHIBI_STAGED_WASM_FILE), files.asr.wasm);
  assert(files.asr.glue.endsWith(CHIBI_STAGED_GLUE_FILE), files.asr.glue);
  assert(
    files.asrV2.wasm.endsWith(CHIBI_V2_STAGED_WASM_FILE),
    files.asrV2.wasm,
  );
  assert(
    files.asrV2.glue.endsWith(CHIBI_V2_STAGED_GLUE_FILE),
    files.asrV2.glue,
  );
  assert(files.asrV2.wasm.includes("asr-v2"), files.asrV2.wasm);
});

test("chibi model ids: both the original and v2 are local models", () => {
  assertEquals(isChibiAsrModelId("chibi-asr"), true);
  assertEquals(isChibiAsrModelId("chibi-asr-v2"), true);
  assertEquals(isChibiAsrModelId("whisper-large-v3"), false);
});

test("chibi model file paths are per model", () => {
  const asr = new ChibiAsr({ dataDir: "/data" });
  try {
    assert(
      asr
        .modelFilePath("chibi-asr")
        .startsWith("/data/models/chibi-asr/chibi-runtime/"),
      asr.modelFilePath("chibi-asr"),
    );
    assert(
      asr
        .modelFilePath("chibi-asr-v2")
        .startsWith("/data/models/chibi-asr-v2/chibi-runtime/"),
      asr.modelFilePath("chibi-asr-v2"),
    );
    assert(
      asr.modelFilePath("chibi-asr-v2").includes("chibi-asr-v2-int8.gguf"),
      asr.modelFilePath("chibi-asr-v2"),
    );
  } finally {
    asr.close();
  }
});

test("chibi v2 download checks the model name in its errors and rejects unknown models", async () => {
  const asr = new ChibiAsr({
    dataDir: "/nonexistent",
    fetch: () => Promise.resolve(new Response("nope", { status: 404 })),
  });
  try {
    await assertRejects(
      () => asr.ensureModel("chibi-asr-v2"),
      CoreError,
      "Could not download the chibi-asr-v2 model: HTTP 404",
    );
    await assertRejects(
      () => asr.transcribe(new Int16Array([1, 2, 3]), "whisper-large-v3"),
      CoreError,
      "Unknown local speech-to-text model: whisper-large-v3",
    );
  } finally {
    asr.close();
  }
});
