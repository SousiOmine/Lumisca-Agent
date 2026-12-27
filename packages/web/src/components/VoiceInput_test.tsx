import { test } from "bun:test";
import { assert, assertStringIncludes } from "@std/assert";
import { createElement } from "preact";
import { renderToString } from "preact-render-to-string";
import { initLocale } from "../i18n.ts";
import { ComposerActions } from "./ComposerFooter.tsx";
import { VoiceWaveform } from "./VoiceWaveform.tsx";

test("ComposerActions: the recording button becomes the stop button", () => {
  initLocale("ja");
  const html = renderToString(
    createElement(ComposerActions, {
      onSubmit: () => {},
      submitLabel: "送信",
      voice: { phase: "recording", onStart: () => {}, onStop: () => {} },
    }),
  );
  assertStringIncludes(html, 'aria-label="音声入力を停止"');
  assertStringIncludes(html, "tabler-icon-player-stop");
  assert(!html.includes("tabler-icon-microphone"));
});

test("ComposerActions: a transcribing voice button spins its loader", () => {
  initLocale("ja");
  const html = renderToString(
    createElement(ComposerActions, {
      onSubmit: () => {},
      submitLabel: "送信",
      voice: { phase: "transcribing", onStart: () => {}, onStop: () => {} },
    }),
  );
  assertStringIncludes(html, 'aria-label="文字起こし中…"');
  assertStringIncludes(html, "tabler-icon-loader-2");
  assertStringIncludes(html, "spin");
  assert(!html.includes("tabler-icon-microphone"));
});

test("ComposerActions: an idle voice button starts the microphone", () => {
  initLocale("ja");
  const html = renderToString(
    createElement(ComposerActions, {
      onSubmit: () => {},
      submitLabel: "送信",
      voice: { phase: "idle", onStart: () => {}, onStop: () => {} },
    }),
  );
  assertStringIncludes(html, 'aria-label="音声入力"');
  assertStringIncludes(html, "tabler-icon-microphone");
});

test("VoiceWaveform: the canvas is hidden from assistive technology", () => {
  const html = renderToString(createElement(VoiceWaveform, { analyser: null }));
  assertStringIncludes(html, 'class="input-voice-wave"');
  assert(html.includes('aria-hidden="true"'));
});
