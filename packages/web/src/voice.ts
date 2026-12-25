/**
 * Voice-input audio helpers: turn a browser recording into the one format
 * the server accepts.
 *
 * The server takes 16 kHz mono 16-bit PCM WAV for every provider — the
 * remote endpoints accept WAV uploads and chibi-asr's Recognizer reads Int16
 * samples at 16 kHz — so the conversion happens here once, whatever
 * container the browser's MediaRecorder produced (WebM/Opus on Chromium and
 * Firefox, MP4/AAC on Safari).
 */

export const VOICE_SAMPLE_RATE = 16000;
/** Longest recording the composer accepts; the server-side upload cap covers
 * the WAV of this length with room for the header. */
export const MAX_VOICE_RECORDING_MS = 5 * 60 * 1000;

/** Encode Int16 samples as a PCM16 WAV file. */
export function encodeWav16(
  samples: Int16Array,
  sampleRate = VOICE_SAMPLE_RATE,
): Uint8Array<ArrayBuffer> {
  const dataSize = samples.length * 2;
  const bytes = new Uint8Array(44 + dataSize);
  const view = new DataView(bytes.buffer);
  const tag = (offset: number, text: string) => {
    for (let i = 0; i < 4; i++) bytes[offset + i] = text.charCodeAt(i);
  };
  tag(0, "RIFF");
  view.setUint32(4, 36 + dataSize, true);
  tag(8, "WAVE");
  tag(12, "fmt ");
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true); // PCM
  view.setUint16(22, 1, true); // mono
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, sampleRate * 2, true); // byte rate
  view.setUint16(32, 2, true); // block align
  view.setUint16(34, 16, true); // bits per sample
  tag(36, "data");
  view.setUint32(40, dataSize, true);
  for (let i = 0; i < samples.length; i++) {
    view.setInt16(44 + i * 2, samples[i]!, true);
  }
  return bytes;
}

/** Decode a MediaRecorder blob and resample it to 16 kHz mono PCM16 WAV. */
export async function wavFromBlob(
  blob: Blob,
): Promise<Uint8Array<ArrayBuffer>> {
  const AudioCtor =
    globalThis.AudioContext ??
    (
      globalThis as unknown as {
        webkitAudioContext?: typeof AudioContext;
      }
    ).webkitAudioContext;
  if (AudioCtor === undefined) {
    throw new Error("AudioContext is not available");
  }
  const decoder = new AudioCtor();
  try {
    const decoded = await decoder.decodeAudioData(await blob.arrayBuffer());
    const frames = Math.max(1, Math.ceil(decoded.duration * VOICE_SAMPLE_RATE));
    const offline = new OfflineAudioContext(1, frames, VOICE_SAMPLE_RATE);
    const source = offline.createBufferSource();
    source.buffer = decoded;
    source.connect(offline.destination);
    source.start();
    const rendered = await offline.startRendering();
    const channel = rendered.getChannelData(0);
    const samples = new Int16Array(channel.length);
    for (let i = 0; i < channel.length; i++) {
      const value = Math.max(-1, Math.min(1, channel[i] ?? 0));
      samples[i] = Math.round(value * 32767);
    }
    return encodeWav16(samples, VOICE_SAMPLE_RATE);
  } finally {
    void decoder.close().catch(() => undefined);
  }
}
