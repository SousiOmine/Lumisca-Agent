/**
 * The WAV container the composer sends: 16 kHz mono 16-bit PCM.
 *
 * Both kinds of provider take this one shape — the remote endpoints accept
 * WAV/audio uploads, and chibi-asr's Recognizer reads Int16 samples at
 * 16 kHz — so the client fixes the format once and the server never has to
 * convert between providers.
 */

export const ASR_SAMPLE_RATE = 16000;
export const ASR_CHANNELS = 1;

export interface WavData {
  sampleRate: number;
  channels: number;
  samples: Int16Array;
}

/** Parse the PCM16 WAV the composer uploads. Throws an Error naming what is
 * wrong; the caller turns it into a 400. */
export function parseWav(bytes: Uint8Array): WavData {
  if (bytes.length < 44) throw new Error("WAV data is too short");
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const tag = (offset: number) =>
    String.fromCharCode(
      bytes[offset]!,
      bytes[offset + 1]!,
      bytes[offset + 2]!,
      bytes[offset + 3]!,
    );
  if (tag(0) !== "RIFF" || tag(8) !== "WAVE") {
    throw new Error("not a RIFF/WAVE file");
  }
  let format: number | undefined;
  let channels = 0;
  let sampleRate = 0;
  let bitsPerSample = 0;
  let data: Uint8Array | undefined;
  let offset = 12;
  while (offset + 8 <= bytes.length) {
    const id = tag(offset);
    const size = view.getUint32(offset + 4, true);
    const body = offset + 8;
    if (id === "fmt ") {
      if (size < 16 || body + 16 > bytes.length) {
        throw new Error("WAV fmt chunk is truncated");
      }
      format = view.getUint16(body, true);
      channels = view.getUint16(body + 2, true);
      sampleRate = view.getUint32(body + 4, true);
      bitsPerSample = view.getUint16(body + 14, true);
    } else if (id === "data") {
      const end = Math.min(body + size, bytes.length);
      data = bytes.subarray(body, end);
    }
    offset = body + size + (size % 2);
  }
  if (format === undefined || data === undefined) {
    throw new Error("WAV file has no fmt or data chunk");
  }
  if (format !== 1) throw new Error("WAV format must be PCM");
  if (channels !== ASR_CHANNELS) {
    throw new Error(`WAV must be mono, got ${channels} channels`);
  }
  if (sampleRate !== ASR_SAMPLE_RATE) {
    throw new Error(`WAV must be ${ASR_SAMPLE_RATE} Hz, got ${sampleRate}`);
  }
  if (bitsPerSample !== 16) {
    throw new Error("WAV must be 16-bit PCM");
  }
  // A trailing odd byte cannot hold a complete sample.
  const sampleCount = Math.floor(data.byteLength / 2);
  const samples = new Int16Array(sampleCount);
  const dataView = new DataView(data.buffer, data.byteOffset, sampleCount * 2);
  for (let i = 0; i < sampleCount; i++) {
    samples[i] = dataView.getInt16(i * 2, true);
  }
  return { sampleRate, channels, samples };
}
