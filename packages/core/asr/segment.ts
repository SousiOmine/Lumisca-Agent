import { ASR_SAMPLE_RATE } from "./wav.ts";

/** Longest stretch one recognize call may read: the model was trained on
 * utterances of up to 20 seconds; 18 leaves the padding recognize adds on
 * both sides inside that budget. */
const MAX_UTTERANCE_SECONDS = 18;
/** A cut is searched between these two distances from the chunk's start.
 * The upper bound keeps the chunk under the limit; the lower bound keeps
 * the chunks from becoming fragments of a single breath. */
const MIN_CHUNK_SECONDS = 6;
const MAX_CHUNK_SECONDS = 15;
const FRAME_MS = 20;

/**
 * Split a recording into stretches a single recognize call can read.
 *
 * Short recordings pass through untouched. A longer one is cut at the
 * quietest 20 ms frame between 6 and 15 seconds in, where speech is most
 * likely to pause, and the remainder is split the same way. The model adds
 * its own silence around each stretch, so a cut inside a word costs only
 * that word's edges, not the whole chunk.
 */
export function splitUtterances(
  samples: Int16Array,
  sampleRate = ASR_SAMPLE_RATE,
): Int16Array[] {
  if (samples.length === 0) return [];
  const maxSamples = MAX_UTTERANCE_SECONDS * sampleRate;
  if (samples.length <= maxSamples) return [samples];
  const frame = Math.max(1, Math.round((FRAME_MS * sampleRate) / 1000));
  const energy: number[] = [];
  for (let at = 0; at < samples.length; at += frame) {
    const end = Math.min(at + frame, samples.length);
    let sum = 0;
    for (let i = at; i < end; i++) {
      const s = samples[i]! / 32768;
      sum += s * s;
    }
    energy.push(sum / (end - at));
  }
  const chunks: Int16Array[] = [];
  let start = 0;
  while (samples.length - start > maxSamples) {
    const from = Math.floor((start + MIN_CHUNK_SECONDS * sampleRate) / frame);
    const to = Math.floor((start + MAX_CHUNK_SECONDS * sampleRate) / frame);
    let best = from;
    for (let f = from + 1; f < to; f++) {
      if ((energy[f] ?? 0) < (energy[best] ?? 0)) best = f;
    }
    const cut = Math.min(best * frame, samples.length);
    // A pathological frame table must still make progress.
    const end =
      cut > start ? cut : Math.min(start + maxSamples, samples.length);
    chunks.push(samples.subarray(start, end));
    start = end;
  }
  if (start < samples.length) chunks.push(samples.subarray(start));
  return chunks;
}
