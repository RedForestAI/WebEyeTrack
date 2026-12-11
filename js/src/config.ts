import { AdaptiveRateOptions } from './scheduler';

// Runtime options controlling WebEyeTrack's compute/energy behaviour.
//
// Every optimization is an independent switch so it can be measured in
// isolation (ablation). BASELINE_OPTIONS reproduces the original
// implementation exactly (the one released with the ECCV paper, commit
// 75fbd2f); OPTIMIZED_OPTIONS turns every improvement on.

export interface EfficiencyOptions {
  // How the main thread schedules frame capture.
  //  'raf'  - requestAnimationFrame: runs at the display refresh rate
  //           (60-120 Hz), even when the camera has not produced a new frame.
  //  'rvfc' - requestVideoFrameCallback: runs once per new camera frame.
  frameScheduler: 'raf' | 'rvfc';

  // Skip the per-frame GPU->CPU readback (drawImage + getImageData) when the
  // worker is still busy with a previous frame and would drop this one anyway.
  skipCaptureWhenBusy: boolean;

  // How a frame is handed to the worker.
  //  'imagedata'   - full-frame getImageData on the main thread (CPU copy).
  //  'imagebitmap' - createImageBitmap on the main thread (no CPU readback);
  //                  the worker reads back only the face region it needs.
  frameTransport: 'imagedata' | 'imagebitmap';

  // MediaPipe FaceLandmarker running mode. 'VIDEO' tracks the face between
  // frames and only re-runs the face detector when tracking is lost.
  mediapipeRunningMode: 'IMAGE' | 'VIDEO';

  // Whether MediaPipe also runs its blendshape model (unused for gaze).
  mediapipeBlendshapes: boolean;

  // How the eye patch is produced from the frame.
  //  'two-pass' - warp the face to 512x512, crop the eye strip, warp again.
  //  'direct'   - compose the transforms and warp straight to 512x128.
  eyePatchWarp: 'two-pass' | 'direct';

  // How the gaze prediction is read back from the GPU.
  //  'sync'  - arraySync(): blocks the worker until the GPU finishes.
  //  'async' - data(): yields while the GPU finishes.
  gpuReadback: 'sync' | 'async';

  // Only send the gaze point, state and timings back to the main thread
  // (no landmarks, blendshapes or eye-patch pixels).
  slimResults: boolean;

  // Upper bound on inference rate, in Hz. 0 means no cap.
  maxFps: number;

  // Gaze-aware adaptive inference rate (see scheduler.ts): low rate during
  // fixations, full rate when gaze or the eye region moves.
  adaptiveRate: boolean;
  adaptive?: Partial<AdaptiveRateOptions>;

  // Rate of the MediaPipe face-landmark stage, in Hz. 0 runs it on every
  // processed frame (original behaviour). Above 0, frames in between reuse the
  // latest landmarks to crop the eye patch from the *current* frame and still
  // run BlazeGaze, so gaze keeps the full frame rate while the (more costly)
  // landmark model runs at landmarkHz.
  landmarkHz: number;

  // With landmarkHz > 0: re-run the landmark model early when the cropped eye
  // region changes a lot since the last landmark run (head motion, blink).
  landmarkGuard: boolean;
  // Mean absolute grey-level difference (0-255) of a 16x8 thumbnail of the
  // eye region that counts as "changed".
  landmarkGuardThreshold?: number;
}

export const BASELINE_OPTIONS: EfficiencyOptions = {
  frameScheduler: 'raf',
  skipCaptureWhenBusy: false,
  frameTransport: 'imagedata',
  mediapipeRunningMode: 'IMAGE',
  mediapipeBlendshapes: true,
  eyePatchWarp: 'two-pass',
  gpuReadback: 'sync',
  slimResults: false,
  maxFps: 0,
  adaptiveRate: false,
  landmarkHz: 0,
  landmarkGuard: false,
};

export const OPTIMIZED_OPTIONS: EfficiencyOptions = {
  frameScheduler: 'rvfc',
  skipCaptureWhenBusy: true,
  frameTransport: 'imagebitmap',
  mediapipeRunningMode: 'VIDEO',
  mediapipeBlendshapes: false,
  eyePatchWarp: 'direct',
  // Async readback measured slower than sync in the worker (the readback
  // wait grew from ~6.5 to ~10 ms per frame), so it stays off.
  gpuReadback: 'sync',
  slimResults: true,
  maxFps: 0,
  adaptiveRate: false,
  landmarkHz: 0,
  landmarkGuard: false,
};

// OPTIMIZED_OPTIONS plus gaze-aware adaptive inference rate.
export const ADAPTIVE_OPTIONS: EfficiencyOptions = {
  ...OPTIMIZED_OPTIONS,
  adaptiveRate: true,
};

export function resolveOptions(options?: Partial<EfficiencyOptions>): EfficiencyOptions {
  return { ...BASELINE_OPTIONS, ...(options ?? {}) };
}
