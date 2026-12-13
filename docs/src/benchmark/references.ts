// Reference workloads for the energy benchmark, measured exactly like the
// eye trackers (same clip, same window, same power counters):
//  - "segmenter": MediaPipe selfie segmentation on every frame, the model
//    behind background blur in browser video calls (inference only; the blur
//    compositing is not included, so this is a lower bound for blur).
//  - "playback": the clip plays and every frame is delivered to the page, with
//    no model: the floor any webcam application pays.
import { FilesetResolver, ImageSegmenter } from "@mediapipe/tasks-vision";
import { STAGES } from "./runner";
import type { RunConfig, Stage, VariantRun } from "./runner";
import type { Variant } from "./variants";

const TASKS_VISION_WASM = "https://cdn.jsdelivr.net/npm/@mediapipe/tasks-vision@0.10.35/wasm";
const SELFIE_SEGMENTER =
  "https://storage.googleapis.com/mediapipe-models/image_segmenter/selfie_segmenter/float16/latest/selfie_segmenter.tflite";

export const SEGMENTER: Variant = {
  id: "segmenter",
  label: "Selfie segmentation (background blur)",
  description: "MediaPipe selfie segmenter (GPU) on every frame; inference only, no blur compositing.",
  options: {} as Variant["options"],
};

export const PLAYBACK: Variant = {
  id: "playback",
  label: "Video playback only",
  description: "The clip plays and each frame reaches the page; no model runs.",
  options: {} as Variant["options"],
};

export const REFERENCES = [SEGMENTER, PLAYBACK];

const sleep = (ms: number, signal?: AbortSignal) =>
  new Promise<void>((resolve, reject) => {
    const t = setTimeout(resolve, ms);
    signal?.addEventListener("abort", () => {
      clearTimeout(t);
      reject(new DOMException("Aborted", "AbortError"));
    }, { once: true });
  });

export async function runReference(variant: Variant, cfg: RunConfig): Promise<VariantRun> {
  const tInit = performance.now();
  const video = document.getElementById(cfg.videoElementId) as HTMLVideoElement;
  let segmenter: ImageSegmenter | null = null;
  if (variant.id === SEGMENTER.id) {
    cfg.onProgress?.(0, "loading model");
    const fileset = await FilesetResolver.forVisionTasks(TASKS_VISION_WASM);
    segmenter = await ImageSegmenter.createFromOptions(fileset, {
      baseOptions: { modelAssetPath: SELFIE_SEGMENTER, delegate: "GPU" },
      runningMode: "VIDEO",
      outputCategoryMask: false,
      outputConfidenceMasks: true,
    });
  }
  video.src = cfg.videoSrc;
  video.loop = true;
  video.muted = true;
  await video.play();
  const initMs = performance.now() - tInit;

  // Per-frame loop: one callback per presented video frame, like WebEyeTrack's
  // capture loop. Busy time is the time spent in the callback.
  const counters = { frames: 0, busyMs: 0, enabled: false };
  let running = true;
  let lastMediaTime = -1;
  const onFrame = (_now: number, meta: { mediaTime: number }) => {
    if (!running) return;
    const t0 = performance.now();
    if (segmenter && meta.mediaTime !== lastMediaTime) {
      // Masks stay on the GPU and are released at once, as a blur shader would use them
      segmenter.segmentForVideo(video, performance.now(), (result) => {
        result.confidenceMasks?.forEach((m) => m.close());
      });
    }
    lastMediaTime = meta.mediaTime;
    if (counters.enabled) {
      counters.frames++;
      counters.busyMs += performance.now() - t0;
    }
    (video as any).requestVideoFrameCallback(onFrame);
  };
  if (!("requestVideoFrameCallback" in video)) throw new Error("requestVideoFrameCallback is not supported");
  (video as any).requestVideoFrameCallback(onFrame);

  try {
    cfg.onProgress?.(0, "warming up");
    await sleep(cfg.warmupSec * 1000, cfg.signal);
    const q0 = video.getVideoPlaybackQuality?.().totalVideoFrames ?? 0;
    counters.enabled = true;
    const t0 = performance.now();
    const wallStart = new Date().toISOString();
    const steps = Math.max(1, Math.round(cfg.measureSec * 2));
    for (let i = 0; i < steps; i++) {
      await sleep((cfg.measureSec * 1000) / steps, cfg.signal);
      cfg.onProgress?.((i + 1) / steps, "measuring");
    }
    counters.enabled = false;
    const windowSec = (performance.now() - t0) / 1000;
    const stageMs = Object.fromEntries(STAGES.map((s) => [s, [] as number[]])) as Record<Stage, number[]>;
    return {
      variant,
      initMs,
      windowSec,
      samples: [],
      stageMs,
      proxy: {} as VariantRun["proxy"],
      capture: { ticks: counters.frames, captures: counters.frames, captureMs: 0, callbackMs: counters.busyMs } as VariantRun["capture"],
      worker: { busyMs: 0, dropped: 0, numTensors: 0 } as VariantRun["worker"],
      tensorsAtStart: 0,
      videoFrames: (video.getVideoPlaybackQuality?.().totalVideoFrames ?? 0) - q0,
      pressure: { nominal: 0, fair: 0, serious: 0, critical: 0 },
      longFrameMs: 0,
      wallStart,
      wallEnd: new Date().toISOString(),
    };
  } finally {
    running = false;
    segmenter?.close();
    video.pause();
  }
}
