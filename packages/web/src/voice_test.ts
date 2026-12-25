import { test } from "bun:test";
import { assertEquals } from "@std/assert";
import { encodeWav16, VOICE_SAMPLE_RATE } from "./voice.ts";

test("encodeWav16 writes a 16 kHz mono PCM16 WAV header", () => {
  const samples = new Int16Array([0, 1, -1, 32767, -32768]);
  const wav = encodeWav16(samples);
  const view = new DataView(wav.buffer);
  const tag = (offset: number) =>
    String.fromCharCode(
      wav[offset]!,
      wav[offset + 1]!,
      wav[offset + 2]!,
      wav[offset + 3]!,
    );
  assertEquals(tag(0), "RIFF");
  assertEquals(tag(8), "WAVE");
  assertEquals(tag(12), "fmt ");
  assertEquals(view.getUint32(4, true), 36 + samples.length * 2);
  assertEquals(view.getUint16(20, true), 1);
  assertEquals(view.getUint16(22, true), 1);
  assertEquals(view.getUint32(24, true), VOICE_SAMPLE_RATE);
  assertEquals(view.getUint32(28, true), VOICE_SAMPLE_RATE * 2);
  assertEquals(view.getUint16(34, true), 16);
  assertEquals(tag(36), "data");
  assertEquals(view.getUint32(40, true), samples.length * 2);
  assertEquals(wav.length, 44 + samples.length * 2);
  for (let i = 0; i < samples.length; i++) {
    assertEquals(view.getInt16(44 + i * 2, true), samples[i]);
  }
});

test("encodeWav16 accepts an empty recording", () => {
  const wav = encodeWav16(new Int16Array(0));
  assertEquals(wav.length, 44);
});
