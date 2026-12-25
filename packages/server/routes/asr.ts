import {
  type AsrProvidersView,
  type AsrStatusView,
  type AsrTranscribeView,
  MAX_ASR_AUDIO_BYTES,
} from "@lumisca/core/shared";
import { Hono } from "hono";
import { AppError } from "../errors.ts";

/** The slice of the core these routes need. */
export interface AsrApi {
  /** Whether a composer should offer voice input. */
  status(): Promise<AsrStatusView>;
  /** Provider and model choices for the settings picker. */
  providers(): Promise<AsrProvidersView>;
  /** Transcribe one WAV upload (16 kHz mono 16-bit PCM). */
  transcribe(wav: Uint8Array): Promise<AsrTranscribeView>;
}

/**
 * Speech-to-text for the composer's voice input.
 *
 * The audio goes up as the raw request body (`audio/wav`), the same WAV the
 * client built from the recording; nothing is base64-wrapped a second time.
 * The provider choice and the API keys stay on the server, so the browser
 * never learns which remote service answered.
 */
export function asrRoutes(core: AsrApi): Hono {
  const app = new Hono();

  app.get("/asr", async (c) => {
    return c.json(await core.status());
  });

  app.get("/asr/providers", async (c) => {
    return c.json(await core.providers());
  });

  app.post("/asr/transcribe", async (c) => {
    const length = Number(c.req.header("content-length"));
    if (Number.isFinite(length) && length > MAX_ASR_AUDIO_BYTES) {
      throw new AppError(`audio exceeds ${MAX_ASR_AUDIO_BYTES} bytes`, 413);
    }
    const bytes = new Uint8Array(await c.req.arrayBuffer());
    if (bytes.length === 0) {
      throw new AppError("audio body is empty", 400);
    }
    if (bytes.length > MAX_ASR_AUDIO_BYTES) {
      throw new AppError(`audio exceeds ${MAX_ASR_AUDIO_BYTES} bytes`, 413);
    }
    return c.json(await core.transcribe(bytes));
  });

  return app;
}
