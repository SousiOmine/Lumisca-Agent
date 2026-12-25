import { test } from "bun:test";
import { assertEquals } from "@std/assert";
import { testWav } from "./test-wav.ts";
import { parseWav } from "./wav.ts";

test("parseWav reads 16 kHz mono 16-bit PCM", () => {
  const samples = new Int16Array([0, 1, -1, 1234, -32768, 32767]);
  const parsed = parseWav(testWav(samples));
  assertEquals(parsed.sampleRate, 16000);
  assertEquals(parsed.channels, 1);
  assertEquals(Array.from(parsed.samples), Array.from(samples));
});

test("parseWav rejects files the composer never sends", () => {
  const samples = new Int16Array([1, 2, 3]);
  for (const bad of [
    new Uint8Array([1, 2, 3]),
    testWav(samples, { sampleRate: 8000 }),
    testWav(samples, { channels: 2 }),
    testWav(samples, { bitsPerSample: 8 }),
  ]) {
    let threw = false;
    try {
      parseWav(bad);
    } catch {
      threw = true;
    }
    assertEquals(threw, true);
  }
});
