import { BASELINE_OPTIONS, OPTIMIZED_OPTIONS, ADAPTIVE_OPTIONS } from "webeyetrack";
import type { EfficiencyOptions } from "webeyetrack";

export interface Variant {
  id: string;
  label: string;          // short name shown in the results table
  description: string;
  options: EfficiencyOptions;
}

const single = (id: string, label: string, description: string, patch: Partial<EfficiencyOptions>): Variant => ({
  id,
  label,
  description,
  options: { ...BASELINE_OPTIONS, ...patch },
});

export const BASELINE: Variant = {
  id: "baseline",
  label: "Baseline",
  description: "Original implementation (ECCV, 75fbd2f).",
  options: BASELINE_OPTIONS,
};

export const OPTIMIZED: Variant = {
  id: "optimized",
  label: "Optimized",
  description: "All optimizations on.",
  options: OPTIMIZED_OPTIONS,
};

// One optimization at a time on top of the baseline (ablation).
export const ABLATIONS: Variant[] = [
  single("rvfc", "+rVFC", "Schedule capture per camera frame (requestVideoFrameCallback) instead of per display refresh.", { frameScheduler: "rvfc" }),
  single("skip-busy", "+SkipBusy", "Skip capture while the worker is still busy.", { skipCaptureWhenBusy: true }),
  single("bitmap", "+Bitmap", "Hand frames over as ImageBitmap; read back only the face region in the worker.", { frameTransport: "imagebitmap" }),
  single("mp-video", "+MPVideo", "MediaPipe VIDEO mode (face tracking between frames).", { mediapipeRunningMode: "VIDEO" }),
  single("no-blend", "-Blendshp", "Do not run the unused blendshape model.", { mediapipeBlendshapes: false }),
  single("direct-warp", "+DirWarp", "Single-pass eye-patch warp (bit-identical output).", { eyePatchWarp: "direct" }),
  single("async-read", "+AsyncRd", "Async GPU readback of the gaze prediction.", { gpuReadback: "async" }),
  single("slim", "+Slim", "Send only the gaze point back to the page.", { slimResults: true }),
];

export const CAPPED: Variant = {
  id: "cap10",
  label: "Opt+Cap10",
  description: "Optimized, inference capped at a fixed 10 Hz (naive rate reduction).",
  options: { ...OPTIMIZED_OPTIONS, maxFps: 10 },
};

export const ADAPTIVE: Variant = {
  id: "adaptive",
  label: "Opt+Adapt",
  description: "Optimized plus gaze-aware adaptive rate (low rate in fixations, full rate on movement).",
  options: ADAPTIVE_OPTIONS,
};

export const ADAPTIVE_NO_MOTION: Variant = {
  id: "adaptive-vel",
  label: "Opt+AdaptV",
  description: "Adaptive rate using only gaze velocity (no eye-region pixel trigger).",
  options: { ...ADAPTIVE_OPTIONS, adaptive: { motionTrigger: false } },
};

export const BASELINE_REPEAT: Variant = {
  ...BASELINE,
  id: "baseline-2",
  label: "Baseline#2",
  description: "Baseline again, to detect thermal drift over the session.",
};

export function variantPlan(mode: "quick" | "full"): Variant[] {
  if (mode === "quick") return [BASELINE, OPTIMIZED, ADAPTIVE, BASELINE_REPEAT];
  return [BASELINE, ...ABLATIONS, OPTIMIZED, CAPPED, ADAPTIVE_NO_MOTION, ADAPTIVE, BASELINE_REPEAT];
}
