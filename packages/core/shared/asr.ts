import type { ModelPreference } from "./settings-keys.ts";

/**
 * Speech-to-text providers and models the app can transcribe through.
 *
 * Shared by the server (which calls the provider or runs chibi-asr) and the
 * picker (which lists the choices), so the two cannot name a provider or
 * model differently. chibi-asr runs on the server with WebAssembly, so the
 * page only ever sends recorded audio to its own server.
 */

/** One model a provider can transcribe with. */
export interface AsrModelInfo {
  id: string;
  /** Display name; the id alone is shown when absent. */
  name?: string;
}

export type AsrProviderKind = "remote" | "local";

/** A transcription provider. Remote providers speak the OpenAI-compatible
 * `/audio/transcriptions` endpoint and authenticate with their existing
 * provider API key. */
export interface AsrProviderSpec {
  id: string;
  name: string;
  kind: AsrProviderKind;
  /** Remote: API root the `/audio/transcriptions` path is appended to. */
  baseUrl?: string;
  /** Remote: environment variables that also supply the API key, after the
   * stored provider credential. */
  envKeys?: readonly string[];
  /** Models offered when the provider has no list endpoint (or as the
   * fallback while the live list cannot be fetched). */
  models: readonly AsrModelInfo[];
  /** Remote: fetch the model list from `<baseUrl>/audio/transcriptions/models`. */
  listsModels?: boolean;
}

export const CHIBI_ASR_PROVIDER_ID = "chibi-asr";
export const CHIBI_ASR_MODEL_ID = "chibi-asr";
export const CHIBI_ASR_V2_MODEL_ID = "chibi-asr-v2";

/** Largest upload a transcription request may carry. Five minutes of 16 kHz
 * mono 16-bit PCM is about 9.6 MB. */
export const MAX_ASR_AUDIO_BYTES = 10 * 1024 * 1024;

/** Providers in picker order: the hosted APIs first, the local model last. */
export const ASR_PROVIDER_SPECS: readonly AsrProviderSpec[] = [
  {
    id: "groq",
    name: "Groq",
    kind: "remote",
    baseUrl: "https://api.groq.com/openai/v1",
    envKeys: ["GROQ_API_KEY"],
    models: [
      { id: "whisper-large-v3-turbo", name: "Whisper Large V3 Turbo" },
      { id: "whisper-large-v3", name: "Whisper Large V3" },
    ],
  },
  {
    id: "openrouter",
    name: "OpenRouter",
    kind: "remote",
    baseUrl: "https://openrouter.ai/api/v1",
    envKeys: ["OPENROUTER_API_KEY"],
    models: [
      { id: "openai/whisper-large-v3", name: "Whisper Large V3" },
      { id: "openai/whisper-large-v3-turbo", name: "Whisper Large V3 Turbo" },
      { id: "openai/gpt-4o-transcribe", name: "GPT-4o Transcribe" },
      { id: "openai/gpt-4o-mini-transcribe", name: "GPT-4o mini Transcribe" },
      { id: "deepgram/nova-3", name: "Nova 3" },
    ],
    listsModels: true,
  },
  {
    id: CHIBI_ASR_PROVIDER_ID,
    name: "chibi-asr",
    kind: "local",
    models: [
      { id: CHIBI_ASR_MODEL_ID, name: "chibi-asr" },
      { id: CHIBI_ASR_V2_MODEL_ID, name: "chibi-asr-v2" },
    ],
  },
];

export function asrProviderSpec(id: string): AsrProviderSpec | undefined {
  return ASR_PROVIDER_SPECS.find((spec) => spec.id === id);
}

/** One provider as the settings picker reads it. */
export interface AsrProviderView {
  id: string;
  name: string;
  kind: AsrProviderKind;
  /** Whether the provider can transcribe right now: a remote provider needs
   * its API key; the local model is always available to install. */
  configured: boolean;
  models: readonly AsrModelInfo[];
}

/** GET /api/asr/providers: the picker's choices and the stored selection. */
export interface AsrProvidersView {
  providers: AsrProviderView[];
  /** The stored preference, even when its provider is no longer usable. */
  value: ModelPreference | null;
}

/** GET /api/asr: whether a composer should offer voice input. */
export interface AsrStatusView {
  configured: boolean;
  provider: string | null;
  modelId: string | null;
  mode: AsrProviderKind | null;
}

/** POST /api/asr/transcribe answer. */
export interface AsrTranscribeView {
  text: string;
}
