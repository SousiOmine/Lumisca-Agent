import { test } from "bun:test";
import { assertEquals } from "@std/assert";
import { splitUtterances } from "./segment.ts";

const SR = 16000;

test("splitUtterances passes a short recording through untouched", () => {
  const samples = new Int16Array(5 * SR).fill(1000);
  const chunks = splitUtterances(samples);
  assertEquals(chunks.length, 1);
  assertEquals(chunks[0], samples);
});

test("splitUtterances bounds every chunk and covers the whole recording", () => {
  const samples = new Int16Array(50 * SR);
  for (let i = 0; i < samples.length; i++) {
    samples[i] = Math.round(8000 * Math.sin((2 * Math.PI * 300 * i) / SR));
  }
  const chunks = splitUtterances(samples);
  assertEquals(chunks.length >= 3, true);
  let total = 0;
  for (const chunk of chunks) {
    assertEquals(chunk.length <= 18 * SR, true);
    total += chunk.length;
  }
  assertEquals(total, samples.length);
});

test("splitUtterances cuts inside a quiet pause", () => {
  const samples = new Int16Array(30 * SR).fill(4000);
  // A second of silence around 10 s: the cut should land in it.
  const quietFrom = 10 * SR;
  const quietTo = 11 * SR;
  samples.fill(0, quietFrom, quietTo);
  const chunks = splitUtterances(samples);
  assertEquals(chunks.length >= 2, true);
  const firstLength = chunks[0]!.length;
  assertEquals(firstLength >= quietFrom, true);
  assertEquals(firstLength <= quietTo, true);
});

test("splitUtterances returns nothing for empty audio", () => {
  assertEquals(splitUtterances(new Int16Array(0)), []);
});
