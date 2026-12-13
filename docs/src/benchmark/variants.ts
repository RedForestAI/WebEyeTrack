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

// Landmark model at a reduced rate; BlazeGaze still runs on every frame,
// cropping the eye patch from the current frame with the latest landmarks.
const flm = (hz: number, guard = false): Variant => ({
  id: `flm${hz}${guard ? "-guard" : ""}`,
  label: `Opt+FLM${hz}${guard ? "G" : ""}`,
  description: `Optimized, face landmarks at ${hz} Hz${guard ? " (re-run early when the eye region changes)" : ""}, gaze CNN every frame.`,
  options: { ...OPTIMIZED_OPTIONS, landmarkHz: hz, landmarkGuard: guard },
});
export const LANDMARK_RATES: Variant[] = [flm(3), flm(5), flm(10), flm(5, true)];

export const ADAPTIVE_FLM5: Variant = {
  id: "adaptive-flm5",
  label: "Opt+Adapt+FLM5G",
  description: "Adaptive rate plus face landmarks at 5 Hz with the guard.",
  options: { ...ADAPTIVE_OPTIONS, landmarkHz: 5, landmarkGuard: true },
};

export const BASELINE_REPEAT: Variant = {
  ...BASELINE,
  id: "baseline-2",
  label: "Baseline#2",
  description: "Baseline again, to detect thermal drift over the session.",
};

export type PlanMode = "quick" | "full" | "rates" | "ablation" | "eot";

export function variantPlan(mode: PlanMode): Variant[] {
  // Eye of the Typer clips (WebGazer is appended by the app)
  if (mode === "eot") return [BASELINE, OPTIMIZED, ADAPTIVE, LANDMARK_RATES[3], ADAPTIVE_FLM5];
  if (mode === "quick") return [BASELINE, OPTIMIZED, ADAPTIVE, LANDMARK_RATES[3], BASELINE_REPEAT];
  // Rate-control study only (no single-flag ablations)
  // Single-flag ablations only (the rest of "full")
  if (mode === "ablation") return [BASELINE, ...ABLATIONS, OPTIMIZED, BASELINE_REPEAT];
  if (mode === "rates") return [BASELINE, OPTIMIZED, CAPPED, ADAPTIVE, ...LANDMARK_RATES, ADAPTIVE_FLM5, BASELINE_REPEAT];
  return [BASELINE, ...ABLATIONS, OPTIMIZED, CAPPED, ADAPTIVE_NO_MOTION, ADAPTIVE, ...LANDMARK_RATES, ADAPTIVE_FLM5, BASELINE_REPEAT];
}
