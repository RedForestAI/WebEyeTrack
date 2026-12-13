import { useEffect, useRef, useState } from "react";
import { WebcamClient, WebEyeTrackProxy } from "webeyetrack";
import type { GazeResult } from "webeyetrack";
import type { Variant } from "./variants";

export interface LiveResult {
  variantId: string;
  label: string;
  meanErrPx: number;
  meanErrPctDiag: number;     // % of the viewport diagonal
  meanErrCm: number | null;   // when the screen size is known
  points: number;             // test points with enough samples
  outputFps: number;
  camera: string;
  error?: string;
}

interface Props {
  variant: Variant;
  modelBaseUrl: string;
  screenDiagonalIn: number | null;
  onDone: (r: LiveResult) => void;
}

const CALIB = [
  [0.1, 0.1], [0.5, 0.1], [0.9, 0.1],
  [0.1, 0.5], [0.5, 0.5], [0.9, 0.5],
  [0.1, 0.9], [0.5, 0.9], [0.9, 0.9],
];
const TEST = [
  [0.3, 0.3], [0.7, 0.3], [0.5, 0.5], [0.3, 0.7], [0.7, 0.7],
  [0.2, 0.5], [0.8, 0.5], [0.5, 0.2], [0.5, 0.8],
];
const TEST_DWELL_MS = 2000;
const TEST_SETTLE_MS = 800;   // ignore the saccade onto the target
const MIN_CLICK_GAP_MS = 1200; // the tracker ignores clicks < 1 s apart

const median = (a: number[]) => {
  const s = [...a].sort((x, y) => x - y);
  return s.length ? s[Math.floor(s.length / 2)] : 0;
};

export default function LiveTest({ variant, modelBaseUrl, screenDiagonalIn, onDone }: Props) {
  const [phase, setPhase] = useState<"loading" | "calib" | "test" | "done">("loading");
  const [idx, setIdx] = useState(0);
  const proxyRef = useRef<WebEyeTrackProxy | null>(null);
  const latest = useRef<GazeResult | null>(null);
  const testSamples = useRef<{ t: number; x: number; y: number }[]>([]);
  const resultsCount = useRef(0);
  const lastClick = useRef(0);
  const started = useRef(false);

  useEffect(() => {
    if (started.current) return;
    started.current = true;
    const webcam = new WebcamClient("live-video");
    const proxy = new WebEyeTrackProxy(webcam, {
      efficiency: variant.options,
      clickCalibration: false,
      modelBaseUrl,
    });
    proxyRef.current = proxy;
    proxy.onGazeResults = (r) => {
      latest.current = r;
      resultsCount.current++;
      if (r.gazeState === "open") {
        testSamples.current.push({ t: performance.now(), x: r.normPog[0], y: r.normPog[1] });
      }
    };
    proxy.ready.then(() => setTimeout(() => setPhase("calib"), 1500));
    return () => proxy.dispose();
  }, [variant, modelBaseUrl]);

  // Calibration: the tester looks at the dot and clicks it.
  const onCalibClick = () => {
    const now = performance.now();
    if (now - lastClick.current < MIN_CLICK_GAP_MS || !latest.current) return;
    lastClick.current = now;
    const [px, py] = CALIB[idx];
    proxyRef.current?.addCalibrationPoint(px - 0.5, py - 0.5);
    if (idx + 1 < CALIB.length) setIdx(idx + 1);
    else {
      setIdx(0);
      setTimeout(() => setPhase("test"), 1500);
    }
  };

  // Test: each target is shown for a fixed time; gaze is recorded meanwhile.
  useEffect(() => {
    if (phase !== "test") return;
    let cancelled = false;
    const errors: number[] = [];
    const w = window.innerWidth, h = window.innerHeight;
    const diagPx = Math.hypot(w, h);
    const t0 = performance.now();
    const r0 = resultsCount.current;

    (async () => {
      for (let i = 0; i < TEST.length && !cancelled; i++) {
        setIdx(i);
        const shownAt = performance.now();
        testSamples.current = [];
        await new Promise((r) => setTimeout(r, TEST_DWELL_MS));
        const s = testSamples.current.filter((p) => p.t - shownAt >= TEST_SETTLE_MS);
        if (s.length >= 3) {
          const gx = (median(s.map((p) => p.x)) + 0.5) * w;
          const gy = (median(s.map((p) => p.y)) + 0.5) * h;
          errors.push(Math.hypot(gx - TEST[i][0] * w, gy - TEST[i][1] * h));
        }
      }
      if (cancelled) return;
      const elapsed = (performance.now() - t0) / 1000;
      const meanPx = errors.length ? errors.reduce((a, b) => a + b, 0) / errors.length : NaN;
      // Physical size: CSS px -> cm using the screen's diagonal, when given
      const cmPerPx = screenDiagonalIn
        ? (screenDiagonalIn * 2.54) / Math.hypot(screen.width, screen.height)
        : null;
      const track = (document.getElementById("live-video") as HTMLVideoElement | null)
        ?.srcObject as MediaStream | null;
      const st = track?.getVideoTracks()[0]?.getSettings();
      setPhase("done");
      onDone({
        variantId: variant.id,
        label: variant.label,
        meanErrPx: meanPx,
        meanErrPctDiag: (meanPx / diagPx) * 100,
        meanErrCm: cmPerPx ? meanPx * cmPerPx : null,
        points: errors.length,
        outputFps: (resultsCount.current - r0) / elapsed,
        camera: st ? `${st.width}x${st.height}@${Math.round(st.frameRate ?? 0)}` : "?",
      });
    })();
    return () => { cancelled = true; };
  }, [phase]); // eslint-disable-line react-hooks/exhaustive-deps

  const target = phase === "calib" ? CALIB[idx] : phase === "test" ? TEST[idx] : null;

  return (
    <div className="fixed inset-0 z-50 bg-neutral-900 text-white select-none">
      <video id="live-video" autoPlay playsInline muted className="absolute bottom-2 right-2 w-40 opacity-60" />
      <div className="absolute top-3 left-0 right-0 text-center text-sm text-white/80">
        {phase === "loading" && `Loading ${variant.label}… allow camera access.`}
        {phase === "calib" && `${variant.label} · Calibration ${idx + 1}/${CALIB.length}: look at the dot and click it.`}
        {phase === "test" && `${variant.label} · Test ${idx + 1}/${TEST.length}: keep looking at the dot.`}
      </div>
      {target && (
        <button
          onClick={phase === "calib" ? onCalibClick : undefined}
          className={`absolute -translate-x-1/2 -translate-y-1/2 rounded-full ${
            phase === "calib" ? "h-8 w-8 bg-red-500 cursor-pointer" : "h-5 w-5 bg-emerald-400"
          }`}
          style={{ left: `${target[0] * 100}%`, top: `${target[1] * 100}%` }}
          aria-label="target"
        >
          <span className="block mx-auto h-1.5 w-1.5 rounded-full bg-white" />
        </button>
      )}
    </div>
  );
}
