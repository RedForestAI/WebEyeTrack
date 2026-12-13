import { WebcamClient, WebEyeTrackProxy } from "webeyetrack";
import type { GazeResult, ProxyStats, WorkerStats, CaptureStats } from "webeyetrack";
import type { Variant } from "./variants";

export const STAGES = ["faceLandmarker", "prepareInput", "blazeGaze", "gpuReadback", "kalmanFilter", "total"] as const;
export type Stage = (typeof STAGES)[number];

export interface GazeSample {
  mediaTime: number;   // video time of the frame the gaze came from (s)
  x: number;
  y: number;
  open: boolean;
  face: boolean;
}

export type PressureState = "nominal" | "fair" | "serious" | "critical";

export interface VariantRun {
  variant: Variant;
  initMs: number;
  windowSec: number;
  samples: GazeSample[];
  stageMs: Record<Stage, number[]>;
  proxy: ProxyStats;
  capture: CaptureStats;
  worker: WorkerStats;
  tensorsAtStart: number;
  videoFrames: number;          // frames the video element presented in the window
  pressure: Record<PressureState, number>;
  longFrameMs: number;          // main-thread long animation frame time in the window
  wallStart: string;            // ISO clock time of the window (to align with power logs)
  wallEnd: string;
  error?: string;
}

export interface RunConfig {
  videoElementId: string;
  videoSrc: string;
  modelBaseUrl: string;
  warmupSec: number;
  measureSec: number;
  onProgress?: (fraction: number, phase: string) => void;
  signal?: AbortSignal;
}

const sleep = (ms: number, signal?: AbortSignal) =>
  new Promise<void>((resolve, reject) => {
    const t = setTimeout(resolve, ms);
    signal?.addEventListener("abort", () => {
      clearTimeout(t);
      reject(new DOMException("Aborted", "AbortError"));
    }, { once: true });
  });

function videoFrameCount(video: HTMLVideoElement): number {
  const q = video.getVideoPlaybackQuality?.();
  return q ? q.totalVideoFrames : 0;
}

// Watches the CPU pressure state (Chromium only) during the window.
function watchPressure(): { stop: () => Record<PressureState, number> } {
  const counts: Record<PressureState, number> = { nominal: 0, fair: 0, serious: 0, critical: 0 };
  const PO = (window as any).PressureObserver;
  if (!PO) return { stop: () => counts };
  let observer: any;
  try {
    observer = new PO((records: any[]) => {
      for (const r of records) counts[r.state as PressureState] = (counts[r.state as PressureState] ?? 0) + 1;
    });
    observer.observe("cpu", { sampleInterval: 1000 }).catch(() => undefined);
  } catch {
    return { stop: () => counts };
  }
  return {
    stop: () => {
      try { observer.disconnect(); } catch { /* ignore */ }
      return counts;
    },
  };
}

// Sums main-thread long animation frames (Chromium only).
function watchLongFrames(): { stop: () => number } {
  let total = 0;
  if (!PerformanceObserver.supportedEntryTypes?.includes("long-animation-frame")) return { stop: () => 0 };
  const obs = new PerformanceObserver((list) => {
    for (const e of list.getEntries()) total += e.duration;
  });
  obs.observe({ type: "long-animation-frame", buffered: false });
  return { stop: () => { obs.disconnect(); return total; } };
}

export async function runVariant(variant: Variant, cfg: RunConfig): Promise<VariantRun> {
  const stageMs = Object.fromEntries(STAGES.map((s) => [s, [] as number[]])) as Record<Stage, number[]>;
  const samples: GazeSample[] = [];
  let collecting = false;

  const webcam = new WebcamClient(cfg.videoElementId);
  const tInit = performance.now();
  const proxy = new WebEyeTrackProxy(webcam, {
    efficiency: variant.options,
    clickCalibration: false,
    calibrationWarmUp: false,  // never calibrates: keep the measured path unchanged
    source: { type: "video", src: cfg.videoSrc, loop: true },
    modelBaseUrl: cfg.modelBaseUrl,
  });

  proxy.onGazeResults = (r: GazeResult & { faceDetected?: boolean }) => {
    if (!collecting) return;
    const face = r.faceDetected ?? (r.facialLandmarks?.length ?? 0) > 0;
    samples.push({
      mediaTime: r.timestamp,
      x: r.normPog[0],
      y: r.normPog[1],
      open: r.gazeState === "open",
      face,
    });
    for (const s of STAGES) {
      const v = r.durations?.[s];
      if (typeof v === "number") stageMs[s].push(v);
    }
  };

  try {
    cfg.onProgress?.(0, "loading models");
    await proxy.ready;
    const initMs = performance.now() - tInit;

    cfg.onProgress?.(0, "warming up");
    await sleep(cfg.warmupSec * 1000, cfg.signal);

    // Measurement window
    proxy.resetStats();
    const startStats = await proxy.getWorkerStats();
    const video = webcam.video;
    const frames0 = videoFrameCount(video);
    const pressure = watchPressure();
    const longFrames = watchLongFrames();
    collecting = true;
    const t0 = performance.now();
    const wallStart = new Date().toISOString();

    const steps = Math.max(1, Math.round(cfg.measureSec * 2));
    for (let i = 0; i < steps; i++) {
      await sleep((cfg.measureSec * 1000) / steps, cfg.signal);
      cfg.onProgress?.((i + 1) / steps, "measuring");
    }

    collecting = false;
    const windowSec = (performance.now() - t0) / 1000;
    const wallEnd = new Date().toISOString();
    const worker = await proxy.getWorkerStats();
    return {
      variant,
      initMs,
      windowSec,
      samples,
      stageMs,
      proxy: proxy.getStats(),
      capture: { ...webcam.stats },
      worker,
      tensorsAtStart: startStats.numTensors,
      videoFrames: videoFrameCount(video) - frames0,
      pressure: pressure.stop(),
      longFrameMs: longFrames.stop(),
      wallStart,
      wallEnd,
    };
  } finally {
    proxy.dispose();
  }
}
