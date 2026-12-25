import { errorMessage } from "@lumisca/core/shared";
import { useCallback, useEffect, useRef, useState } from "preact/hooks";
import { api } from "../api.ts";
import { useT } from "../i18n.ts";
import { MAX_VOICE_RECORDING_MS, wavFromBlob } from "../voice.ts";

export type VoicePhase = "idle" | "recording" | "transcribing";

export interface VoiceInput {
  phase: VoicePhase;
  /** How long the current recording has been running. */
  elapsedMs: number;
  /** A failure to show above the input, already localized. */
  error: string | null;
  /** A recording that produced no text. */
  empty: boolean;
  /** Live level source while recording (for the waveform); null otherwise. */
  analyser: AnalyserNode | null;
  start(): void;
  stop(): void;
  cancel(): void;
}

/**
 * The composer's voice input: microphone capture, WAV conversion and the
 * transcription request, as one state machine (idle → recording →
 * transcribing → idle). The recorded audio goes to the app's own server; the
 * browser never talks to a provider.
 */
export function useVoiceInput(onText: (text: string) => void): VoiceInput {
  const t = useT();
  const [phase, setPhase] = useState<VoicePhase>("idle");
  const [elapsedMs, setElapsedMs] = useState(0);
  const [error, setError] = useState<string | null>(null);
  const [empty, setEmpty] = useState(false);
  const [analyser, setAnalyser] = useState<AnalyserNode | null>(null);
  const recorderRef = useRef<MediaRecorder | null>(null);
  const streamRef = useRef<MediaStream | null>(null);
  const chunksRef = useRef<Blob[]>([]);
  const timerRef = useRef<number | null>(null);
  const startedAtRef = useRef(0);
  const cancelledRef = useRef(false);
  const startingRef = useRef(false);
  const requestRef = useRef<AbortController | null>(null);
  const audioRef = useRef<{
    context: AudioContext;
    source: MediaStreamAudioSourceNode;
    gain: GainNode;
  } | null>(null);
  const onTextRef = useRef(onText);
  onTextRef.current = onText;

  const clearTimer = useCallback(() => {
    if (timerRef.current !== null) {
      clearInterval(timerRef.current);
      timerRef.current = null;
    }
  }, []);

  const releaseStream = useCallback(() => {
    for (const track of streamRef.current?.getTracks() ?? []) track.stop();
    streamRef.current = null;
    setAnalyser(null);
    const audio = audioRef.current;
    if (audio !== null) {
      audioRef.current = null;
      audio.source.disconnect();
      audio.gain.disconnect();
      void audio.context.close().catch(() => undefined);
    }
  }, []);

  const finish = useCallback(
    async (blob: Blob) => {
      try {
        const wav = await wavFromBlob(blob);
        const controller = new AbortController();
        requestRef.current = controller;
        const result = await api.transcribeAudio(wav, controller.signal);
        if (requestRef.current === controller) requestRef.current = null;
        const text = result.text.trim();
        if (text === "") {
          setEmpty(true);
        } else {
          onTextRef.current(text);
        }
      } catch (err) {
        if (cancelledRef.current) return;
        setError(t("chat.composer.voice.failed", { error: errorMessage(err) }));
      } finally {
        setPhase("idle");
      }
    },
    [t],
  );

  const start = useCallback(() => {
    if (phase !== "idle" || startingRef.current) return;
    setError(null);
    setEmpty(false);
    if (navigator.mediaDevices?.getUserMedia === undefined) {
      setError(t("chat.composer.voice.insecure"));
      return;
    }
    if (typeof MediaRecorder === "undefined") {
      setError(t("chat.composer.voice.unsupported"));
      return;
    }
    startingRef.current = true;
    cancelledRef.current = false;
    void navigator.mediaDevices
      .getUserMedia({ audio: true })
      .then((stream) => {
        if (cancelledRef.current) {
          for (const track of stream.getTracks()) track.stop();
          return;
        }
        streamRef.current = stream;
        if (globalThis.AudioContext !== undefined) {
          try {
            const context = new AudioContext();
            void context.resume().catch(() => undefined);
            const source = context.createMediaStreamSource(stream);
            const node = context.createAnalyser();
            node.fftSize = 512;
            node.smoothingTimeConstant = 0.4;
            const gain = context.createGain();
            gain.gain.value = 0;
            source.connect(node);
            node.connect(gain);
            gain.connect(context.destination);
            audioRef.current = { context, source, gain };
            setAnalyser(node);
          } catch {
            // No level meter; recording still works.
          }
        }
        const mimeType = [
          "audio/webm;codecs=opus",
          "audio/webm",
          "audio/mp4",
          "audio/ogg;codecs=opus",
        ].find(
          (type) =>
            typeof MediaRecorder.isTypeSupported === "function" &&
            MediaRecorder.isTypeSupported(type),
        );
        const recorder = new MediaRecorder(
          stream,
          mimeType === undefined ? undefined : { mimeType },
        );
        recorderRef.current = recorder;
        chunksRef.current = [];
        recorder.ondataavailable = (event) => {
          if (event.data.size > 0) chunksRef.current.push(event.data);
        };
        recorder.onstop = () => {
          const blob = new Blob(chunksRef.current, {
            type: recorder.mimeType || mimeType || "audio/webm",
          });
          chunksRef.current = [];
          recorderRef.current = null;
          releaseStream();
          if (cancelledRef.current) {
            setPhase("idle");
            return;
          }
          setPhase("transcribing");
          void finish(blob);
        };
        recorder.start();
        startedAtRef.current = Date.now();
        setElapsedMs(0);
        setPhase("recording");
        timerRef.current = window.setInterval(() => {
          const elapsed = Date.now() - startedAtRef.current;
          setElapsedMs(elapsed);
          if (
            elapsed >= MAX_VOICE_RECORDING_MS &&
            recorder.state !== "inactive"
          ) {
            recorder.stop();
          }
        }, 200);
      })
      .catch((err: unknown) => {
        const name = (err as { name?: string })?.name ?? "";
        if (name === "NotAllowedError" || name === "PermissionDeniedError") {
          setError(t("chat.composer.voice.permissionDenied"));
        } else if (
          name === "NotFoundError" ||
          name === "DevicesNotFoundError"
        ) {
          setError(t("chat.composer.voice.noMicrophone"));
        } else if (name === "NotReadableError") {
          setError(t("chat.composer.voice.busy"));
        } else {
          setError(
            t("chat.composer.voice.failed", { error: errorMessage(err) }),
          );
        }
      })
      .finally(() => {
        startingRef.current = false;
      });
  }, [finish, phase, releaseStream, t]);

  const stop = useCallback(() => {
    clearTimer();
    const recorder = recorderRef.current;
    if (recorder !== null && recorder.state !== "inactive") {
      recorder.stop();
    }
  }, [clearTimer]);

  const cancel = useCallback(() => {
    cancelledRef.current = true;
    clearTimer();
    requestRef.current?.abort();
    requestRef.current = null;
    const recorder = recorderRef.current;
    if (recorder !== null && recorder.state !== "inactive") {
      recorder.stop();
    } else {
      releaseStream();
      setPhase("idle");
    }
    setElapsedMs(0);
  }, [clearTimer, releaseStream]);

  useEffect(
    () => () => {
      cancelledRef.current = true;
      clearTimer();
      requestRef.current?.abort();
      const recorder = recorderRef.current;
      if (recorder !== null && recorder.state !== "inactive") recorder.stop();
      releaseStream();
    },
    [clearTimer, releaseStream],
  );

  return { phase, elapsedMs, error, empty, analyser, start, stop, cancel };
}
