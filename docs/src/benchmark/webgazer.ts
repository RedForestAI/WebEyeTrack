// WebGazer baseline for the benchmark. WebGazer (GPL-3.0-or-later) is loaded
// at runtime from a CDN, only on this page, and is never bundled.
import { STAGES } from "./runner";
import type { GazeSample, RunConfig, Stage, VariantRun } from "./runner";
import type { Variant } from "./variants";

const WEBGAZER_DIST = "https://cdn.jsdelivr.net/npm/webgazer@3.5.3/dist";
const WEBGAZER_URL = `${WEBGAZER_DIST}/webgazer.js`;

export const WEBGAZER: Variant = {
  id: "webgazer",
  label: "WebGazer",
  description: "WebGazer 3.5.3 (TFFacemesh + ridge regression), trained on the clip's calibration clicks.",
  options: {} as Variant["options"],
};

// A click in the clip: the participant looked at (x, y) (normalized screen
// coordinates) at video time t (s).
export interface Click { t: number; x: number; y: number }

let loading: Promise<any> | null = null;
function loadWebGazer(): Promise<any> {
  if ((window as any).webgazer) return Promise.resolve((window as any).webgazer);
  loading ??= new Promise((resolve, reject) => {
    const s = document.createElement("script");
    s.src = WEBGAZER_URL;
    s.crossOrigin = "anonymous";
    s.onload = () => resolve((window as any).webgazer);
    s.onerror = () => reject(new Error(`could not load ${WEBGAZER_URL}`));
    document.head.appendChild(s);
  });
  return loading;
}

// WebGazer runs its whole pipeline on the main thread in a
// requestAnimationFrame loop whose body awaits the prediction. A loop
// iteration therefore lasts from the rAF callback until the loop schedules
// its next frame; we sum those spans as busy time (comparable to the worker
// busy time of WebEyeTrack, which also includes GPU waits).
const rafTimer = { busyMs: 0, iterations: 0, total: 0, enabled: false };
let rafPatched = false;
function patchRaf() {
  if (rafPatched) return;
  rafPatched = true;
  const orig = window.requestAnimationFrame.bind(window);
  let started: number | null = null;
  window.requestAnimationFrame = (cb: FrameRequestCallback) => {
    if (started !== null) {
      rafTimer.total++;
      if (rafTimer.enabled) {
        rafTimer.busyMs += performance.now() - started;
        rafTimer.iterations++;
      }
      started = null;
    }
    return orig((ts) => {
      started = performance.now();
      cb(ts);
    });
  };
}

const sleep = (ms: number, signal?: AbortSignal) =>
  new Promise<void>((resolve, reject) => {
    const t = setTimeout(resolve, ms);
    signal?.addEventListener("abort", () => {
      clearTimeout(t);
      reject(new DOMException("Aborted", "AbortError"));
    }, { once: true });
  });

export async function runWebGazer(cfg: RunConfig & { clicks?: Click[] }): Promise<VariantRun> {
  patchRaf();
  const tInit = performance.now();
  const wg = await loadWebGazer();
  const video = document.getElementById(cfg.videoElementId) as HTMLVideoElement;
  video.src = cfg.videoSrc;
  video.loop = true;
  video.muted = true;
  await video.play();
  const stream: MediaStream = (video as any).captureStream?.() ?? (video as any).mozCaptureStream?.();
  if (!stream) throw new Error("captureStream() is not supported");

  const samples: GazeSample[] = [];
  let collecting = false;
  // The FaceMesh runtime files ship with WebGazer; the default path is relative to the page.
  wg.params.faceMeshSolutionPath = `${WEBGAZER_DIST}/mediapipe/face_mesh`;
  wg.saveDataAcrossSessions(false);
  wg.params.showVideo = false;
  wg.params.showFaceOverlay = false;
  wg.params.showFaceFeedbackBox = false;
  wg.params.showGazeDot = false;
  wg.setRegression("ridge").setTracker("TFFacemesh");
  wg.setStaticVideo(stream);
  wg.setGazeListener((data: { x: number; y: number } | null) => {
    if (!collecting || !data) return;
    samples.push({
      mediaTime: video.currentTime,
      x: data.x / window.innerWidth,
      y: data.y / window.innerHeight,
      open: true,
      face: true,
    });
  });
  wg.begin();
  wg.removeMouseEventListeners();
  wg.showVideoPreview(false).showPredictionPoints(false);

  // Feed the clip's calibration clicks to WebGazer as the video passes them.
  const clicks = cfg.clicks ?? [];
  let last = video.currentTime;
  let feeding = true;
  const feed = () => {
    if (!feeding) return;
    const now = video.currentTime;
    for (const c of clicks) {
      const passed = now >= last ? c.t > last && c.t <= now : c.t > last || c.t <= now;
      if (passed) wg.recordScreenPosition(c.x * window.innerWidth, c.y * window.innerHeight, "click");
    }
    last = now;
    (video as any).requestVideoFrameCallback?.(feed) ?? setTimeout(feed, 33);
  };

  try {
    cfg.onProgress?.(0, "loading models");
    // begin() returns before the face model has loaded: wait until the
    // prediction loop is iterating, then restart the clip so that every
    // calibration click is fed.
    const tReady = performance.now();
    const total0 = rafTimer.total;
    while (rafTimer.total - total0 < 10) {
      if (performance.now() - tReady > 90000) throw new Error("WebGazer did not start");
      await sleep(200, cfg.signal);
    }
    const initMs = performance.now() - tInit;
    video.currentTime = 0;
    last = 0;
    feed();

    cfg.onProgress?.(0, "warming up");
    await sleep(cfg.warmupSec * 1000, cfg.signal);

    rafTimer.busyMs = 0;
    rafTimer.iterations = 0;
    rafTimer.enabled = true;
    const q0 = video.getVideoPlaybackQuality?.().totalVideoFrames ?? 0;
    collecting = true;
    const t0 = performance.now();
    const wallStart = new Date().toISOString();
    const steps = Math.max(1, Math.round(cfg.measureSec * 2));
    for (let i = 0; i < steps; i++) {
      await sleep((cfg.measureSec * 1000) / steps, cfg.signal);
      cfg.onProgress?.((i + 1) / steps, "measuring");
    }
    collecting = false;
    rafTimer.enabled = false;
    const windowSec = (performance.now() - t0) / 1000;
    const stageMs = Object.fromEntries(STAGES.map((s) => [s, [] as number[]])) as Record<Stage, number[]>;
    return {
      variant: WEBGAZER,
      initMs,
      windowSec,
      samples,
      stageMs,
      // The page-level counters WebEyeTrack reports; WebGazer's loop time is
      // reported as main-thread callback time.
      proxy: {} as VariantRun["proxy"],
      capture: { ticks: rafTimer.iterations, captures: rafTimer.iterations, captureMs: 0, callbackMs: rafTimer.busyMs } as VariantRun["capture"],
      worker: { busyMs: 0, dropped: 0, numTensors: 0 } as VariantRun["worker"],
      tensorsAtStart: 0,
      videoFrames: (video.getVideoPlaybackQuality?.().totalVideoFrames ?? 0) - q0,
      pressure: { nominal: 0, fair: 0, serious: 0, critical: 0 },
      longFrameMs: 0,
      wallStart,
      wallEnd: new Date().toISOString(),
    };
  } finally {
    feeding = false;
    collecting = false;
    try { wg.pause(); wg.end(); } catch { /* ignore */ }
    stream.getTracks().forEach((t) => t.stop());
    video.pause();
  }
}
