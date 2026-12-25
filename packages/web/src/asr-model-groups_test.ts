import { test } from "bun:test";
import { assertEquals } from "@std/assert";
import { buildAsrModelList } from "./asr-model-groups.ts";

const providers = [
  {
    id: "groq",
    name: "Groq",
    models: [
      { id: "whisper-large-v3-turbo", name: "Whisper Large V3 Turbo" },
      { id: "whisper-large-v3", name: "Whisper Large V3" },
    ],
  },
  {
    id: "chibi-asr",
    name: "chibi-asr",
    models: [{ id: "chibi-asr", name: "chibi-asr" }],
  },
];

test("buildAsrModelList makes one section per provider", () => {
  const list = buildAsrModelList({
    providers,
    current: null,
    recent: [],
    query: "",
  });
  assertEquals(
    list.groups.map((g) => g.key),
    ["groq", "chibi-asr"],
  );
  assertEquals(list.total, 3);
  assertEquals(list.empty, false);
  assertEquals(list.groups[0]!.rows[0]!.modelId, "whisper-large-v3-turbo");
});

test("buildAsrModelList searches by provider name, id and model id", () => {
  const byProviderName = buildAsrModelList({
    providers,
    current: null,
    recent: [],
    query: "groq",
  });
  assertEquals(
    byProviderName.groups.map((g) => g.key),
    ["groq"],
  );
  const byModel = buildAsrModelList({
    providers,
    current: null,
    recent: [],
    query: "turbo",
  });
  assertEquals(
    byModel.groups[0]!.rows.map((r) => r.modelId),
    ["whisper-large-v3-turbo"],
  );
  const none = buildAsrModelList({
    providers,
    current: null,
    recent: [],
    query: "zzz",
  });
  assertEquals(none.empty, true);
});

test("buildAsrModelList puts the current and recent picks first", () => {
  const list = buildAsrModelList({
    providers,
    current: { provider: "chibi-asr", modelId: "chibi-asr" },
    recent: [
      { provider: "gone", modelId: "old" },
      { provider: "groq", modelId: "whisper-large-v3" },
      { provider: "chibi-asr", modelId: "chibi-asr" },
    ],
    query: "",
  });
  assertEquals(list.groups[0]!.kind, "recent");
  assertEquals(
    list.groups[0]!.rows.map((r) => `${r.provider}/${r.modelId}`),
    ["chibi-asr/chibi-asr", "groq/whisper-large-v3"],
  );
});
