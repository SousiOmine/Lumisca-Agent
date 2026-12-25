import { useEffect, useRef } from "preact/hooks";

const BAR_WIDTH = 2;
const BAR_STEP = 4;
const SAMPLE_MS = 80;
const MIN_HEIGHT = 2;

/** Live input level as vertical bars that enter at the right edge and move
 * left. */
export function VoiceWaveform({ analyser }: { analyser: AnalyserNode | null }) {
  const canvasRef = useRef<HTMLCanvasElement>(null);
  useEffect(() => {
    const canvas = canvasRef.current;
    if (analyser === null || canvas === null) return;
    const ctx = canvas.getContext("2d");
    if (ctx === null) return;
    const samples = new Float32Array(analyser.fftSize);
    const bars: Array<{ born: number; level: number }> = [];
    let width = 1;
    let height = 1;
    let color = "";
    const fit = () => {
      const rect = canvas.getBoundingClientRect();
      width = Math.max(1, Math.round(rect.width));
      height = Math.max(1, Math.round(rect.height));
      const dpr = globalThis.devicePixelRatio || 1;
      canvas.width = Math.round(width * dpr);
      canvas.height = Math.round(height * dpr);
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      color = getComputedStyle(canvas).color;
    };
    fit();
    const observer = new ResizeObserver(fit);
    observer.observe(canvas);
    let frame = 0;
    let lastSample = -SAMPLE_MS;
    const draw = (now: number) => {
      frame = requestAnimationFrame(draw);
      if (now - lastSample >= SAMPLE_MS) {
        lastSample = now;
        analyser.getFloatTimeDomainData(samples);
        let sum = 0;
        for (const sample of samples) sum += sample * sample;
        const rms = Math.sqrt(sum / samples.length);
        bars.push({ born: now, level: Math.min(1, rms * 5) });
      }
      ctx.clearRect(0, 0, width, height);
      ctx.fillStyle = color;
      const speed = BAR_STEP / SAMPLE_MS;
      for (let i = bars.length - 1; i >= 0; i--) {
        const bar = bars[i]!;
        const x = width - BAR_WIDTH - (now - bar.born) * speed;
        if (x + BAR_WIDTH < 0) {
          bars.splice(0, i + 1);
          break;
        }
        const barHeight = MIN_HEIGHT + (height - MIN_HEIGHT) * bar.level;
        const y = (height - barHeight) / 2;
        ctx.beginPath();
        ctx.roundRect(x, y, BAR_WIDTH, barHeight, BAR_WIDTH / 2);
        ctx.fill();
      }
    };
    frame = requestAnimationFrame(draw);
    return () => {
      cancelAnimationFrame(frame);
      observer.disconnect();
    };
  }, [analyser]);
  return (
    <canvas ref={canvasRef} className="input-voice-wave" aria-hidden="true" />
  );
}
