import type { CredentialStore } from "../ai/catalog.ts";
import { CoreError } from "../errors.ts";
import type { EnvReader } from "../models/custom.ts";
import { processEnv } from "../models/custom.ts";
import type { SettingsRepo } from "../settings/repo.ts";
import type {
  AsrModelInfo,
  AsrProviderSpec,
  AsrProvidersView,
  AsrProviderView,
  AsrStatusView,
  AsrTranscribeView,
} from "../shared/asr.ts";
import { ASR_PROVIDER_SPECS, asrProviderSpec } from "../shared/asr.ts";
import type { Locale } from "../shared/i18n/mod.ts";
import { withRequestTimeout } from "../shared/misc.ts";
import {
  ASR_MODEL_KEY,
  parseModelPreference,
} from "../shared/settings-keys.ts";
import { ChibiAsr, type ChibiAsrFetch } from "./chibi.ts";
import { parseWav } from "./wav.ts";

export type AsrFetch = ChibiAsrFetch;

export interface AsrServiceOptions {
  settings: SettingsRepo;
  credentials: CredentialStore;
  /** Directory the local model is downloaded into. */
  dataDir: string;
  language: () => Locale;
  env?: EnvReader;
  /** Tests replace the HTTP transport so nothing reaches the network. */
  fetch?: AsrFetch;
  /** Tests replace the local model so no 30 MB download is needed. */
  chibi?: Pick<ChibiAsr, "transcribe">;
  /** How long a fetched OpenRouter model list is reused. */
  modelListTtlMs?: number;
}

/** Timeout for one remote transcription request: a 5-minute recording can
 * take a while upstream, but a hung connection must not hold the request. */
const TRANSCRIBE_TIMEOUT_MS = 120_000;
const MODEL_LIST_TIMEOUT_MS = 15_000;
const MODEL_LIST_TTL_MS = 10 * 60 * 1000;

/**
 * Speech-to-text for the composer's voice input.
 *
 * Reads the selected model from the `model_asr` setting. Remote providers
 * (Groq, OpenRouter) are called through the OpenAI-compatible
 * `/audio/transcriptions` endpoint with the provider's existing API key;
 * chibi-asr runs here with WebAssembly. The client never learns which kind
 * of provider answered.
 */
export class AsrService {
  private readonly settings: SettingsRepo;
  private readonly credentials: CredentialStore;
  private readonly language: () => Locale;
  private readonly env: EnvReader;
  private readonly fetchImpl: AsrFetch;
  private readonly chibi: Pick<ChibiAsr, "transcribe">;
  private readonly modelListTtlMs: number;
  private readonly modelLists = new Map<
    string,
    { at: number; models: AsrModelInfo[] }
  >();

  constructor(options: AsrServiceOptions) {
    this.settings = options.settings;
    this.credentials = options.credentials;
    this.language = options.language;
    this.env = options.env ?? processEnv;
    this.fetchImpl =
      options.fetch ?? ((url, init) => globalThis.fetch(url, init));
    this.chibi = options.chibi ?? new ChibiAsr({ dataDir: options.dataDir });
    this.modelListTtlMs = options.modelListTtlMs ?? MODEL_LIST_TTL_MS;
  }

  /** Whether the composer should offer voice input. */
  async status(): Promise<AsrStatusView> {
    const pref = this.preference();
    if (pref === undefined) {
      return { configured: false, provider: null, modelId: null, mode: null };
    }
    const spec = asrProviderSpec(pref.provider);
    if (spec === undefined || pref.modelId.trim() === "") {
      return { configured: false, provider: null, modelId: null, mode: null };
    }
    const configured = await this.providerConfigured(spec);
    if (!configured) {
      return { configured: false, provider: null, modelId: null, mode: null };
    }
    return {
      configured: true,
      provider: spec.id,
      modelId: pref.modelId,
      mode: spec.kind,
    };
  }

  /** Choices for the settings picker and the stored selection. */
  async providers(): Promise<AsrProvidersView> {
    const views: AsrProviderView[] = [];
    for (const spec of ASR_PROVIDER_SPECS) {
      views.push({
        id: spec.id,
        name: spec.name,
        kind: spec.kind,
        configured: await this.providerConfigured(spec),
        models: spec.listsModels ? await this.modelsOf(spec) : spec.models,
      });
    }
    return { providers: views, value: this.preference() ?? null };
  }

  /** Transcribe a WAV upload (16 kHz mono 16-bit PCM). */
  async transcribe(wav: Uint8Array): Promise<AsrTranscribeView> {
    const pref = this.preference();
    const spec =
      pref === undefined ? undefined : asrProviderSpec(pref.provider);
    if (pref === undefined || spec === undefined) {
      throw new CoreError("Speech-to-text model is not configured", "invalid");
    }
    if (!(await this.providerConfigured(spec))) {
      throw new CoreError(
        `${spec.name} has no API key configured`,
        "unavailable",
      );
    }
    const audio = parseAudio(wav);
    if (spec.kind === "local") {
      const text = await this.chibi.transcribe(audio.samples, pref.modelId);
      return { text: text.trim() };
    }
    const key = await this.apiKey(spec);
    if (key === undefined) {
      throw new CoreError(
        `${spec.name} has no API key configured`,
        "unavailable",
      );
    }
    return { text: await this.remoteTranscribe(spec, key, pref.modelId, wav) };
  }

  private preference() {
    return parseModelPreference(this.settings.get(ASR_MODEL_KEY));
  }

  private async apiKey(spec: AsrProviderSpec): Promise<string | undefined> {
    const credential = await this.credentials.read(spec.id);
    if (credential?.type === "api_key" && credential.key.trim().length > 0) {
      return credential.key.trim();
    }
    for (const name of spec.envKeys ?? []) {
      const value = this.env()[name]?.trim();
      if (value) return value;
    }
    return undefined;
  }

  private async providerConfigured(spec: AsrProviderSpec): Promise<boolean> {
    if (spec.kind === "local") return true;
    return (await this.apiKey(spec)) !== undefined;
  }

  private async modelsOf(spec: AsrProviderSpec): Promise<AsrModelInfo[]> {
    if (spec.listsModels !== true || spec.baseUrl === undefined) {
      return spec.models as AsrModelInfo[];
    }
    const cached = this.modelLists.get(spec.id);
    if (cached !== undefined && Date.now() - cached.at < this.modelListTtlMs) {
      return cached.models;
    }
    try {
      const response = await this.fetchImpl(
        `${spec.baseUrl}/audio/transcriptions/models`,
        {
          signal: withRequestTimeout(MODEL_LIST_TIMEOUT_MS),
        },
      );
      if (!response.ok) return spec.models as AsrModelInfo[];
      const body = (await response.json()) as {
        data?: Array<{ id?: unknown; name?: unknown }>;
      };
      const models: AsrModelInfo[] = [];
      for (const entry of body.data ?? []) {
        if (typeof entry.id !== "string" || entry.id === "") continue;
        models.push({
          id: entry.id,
          ...(typeof entry.name === "string" && entry.name !== ""
            ? { name: entry.name }
            : {}),
        });
      }
      if (models.length === 0) return spec.models as AsrModelInfo[];
      this.modelLists.set(spec.id, { at: Date.now(), models });
      return models;
    } catch {
      // The static list is the fallback: a picker with no choices because a
      // list request failed would hide a provider that works.
      return spec.models as AsrModelInfo[];
    }
  }

  private async remoteTranscribe(
    spec: AsrProviderSpec,
    key: string,
    modelId: string,
    wav: Uint8Array,
  ): Promise<string> {
    const form = new FormData();
    const bytes = new Uint8Array(wav.byteLength);
    bytes.set(wav);
    form.append("file", new Blob([bytes], { type: "audio/wav" }), "audio.wav");
    form.append("model", modelId);
    form.append("language", this.language());
    form.append("response_format", "json");
    let response: Response;
    try {
      response = await this.fetchImpl(`${spec.baseUrl}/audio/transcriptions`, {
        method: "POST",
        headers: { authorization: `Bearer ${key}` },
        body: form,
        signal: withRequestTimeout(TRANSCRIBE_TIMEOUT_MS),
      });
    } catch (error) {
      throw new CoreError(
        `Could not reach ${spec.name}: ${String(
          (error as Error)?.message ?? error,
        )}`,
        "unavailable",
      );
    }
    const raw = await response.text();
    if (!response.ok) {
      throw new CoreError(
        `${spec.name} transcription failed (${response.status}): ${errorDetail(raw)}`,
        response.status >= 500 ? "unavailable" : "invalid",
      );
    }
    let text: unknown;
    try {
      text = (JSON.parse(raw) as { text?: unknown }).text;
    } catch {
      throw new CoreError(
        `${spec.name} returned a response that is not JSON`,
        "unavailable",
      );
    }
    if (typeof text !== "string") {
      throw new CoreError(
        `${spec.name} returned no transcription text`,
        "unavailable",
      );
    }
    return text.trim();
  }
}

function parseAudio(wav: Uint8Array) {
  try {
    return parseWav(wav);
  } catch (error) {
    throw new CoreError(
      `Invalid audio: ${String((error as Error)?.message ?? error)}`,
      "invalid",
    );
  }
}

/** Pull a readable sentence out of an upstream error body. */
function errorDetail(raw: string): string {
  try {
    const parsed = JSON.parse(raw) as {
      error?: string | { message?: unknown };
      message?: unknown;
    };
    if (typeof parsed.error === "string" && parsed.error !== "") {
      return parsed.error;
    }
    if (
      parsed.error !== null &&
      typeof parsed.error === "object" &&
      typeof parsed.error.message === "string"
    ) {
      return parsed.error.message;
    }
    if (typeof parsed.message === "string" && parsed.message !== "") {
      return parsed.message;
    }
  } catch {
    // Not JSON: fall back to the truncated body.
  }
  return raw.slice(0, 300);
}
