// Gaze-aware adaptive inference scheduling.
//
// Eyes spend most of their time in fixations (~200-400 ms) during which the
// point of gaze barely moves, so running the full pipeline on every camera
// frame mostly re-computes the same answer. This scheduler runs inference at
// a low rate while gaze is stable, and switches to the full rate when either
//  (a) the last predictions show gaze moving faster than a threshold, or
//  (b) a cheap pixel check on the eye region (a ~32x12 grayscale thumbnail,
//      compared with the one from the last inference) shows the eyes or head
//      moved since then.
// (b) catches saccade onsets between low-rate inferences, at the cost of one
// tiny readback per camera frame.

export interface AdaptiveRateOptions {
  lowHz: number;              // inference rate while gaze is stable
  highHz: number;             // inference rate while gaze moves (0 = every frame)
  velocityThreshold: number;  // normalized screen units per second
  holdMs: number;             // stay at the high rate this long after movement
  motionTrigger: boolean;     // use the eye-region pixel check
  motionThreshold: number;    // mean absolute grey-level change (0-255)
}

export const DEFAULT_ADAPTIVE: AdaptiveRateOptions = {
  lowHz: 8,
  highHz: 0,
  velocityThreshold: 0.4,
  holdMs: 300,
  motionTrigger: true,
  motionThreshold: 6,
};

// Normalized [0, 1] rectangle of the eyes in the frame
export type EyeRect = [number, number, number, number]; // x, y, w, h

const THUMB_W = 32;
const THUMB_H = 12;

export class AdaptiveScheduler {
  private opts: AdaptiveRateOptions;
  private lastInference = -Infinity;
  private movingUntil = -Infinity;
  private lastGaze: { x: number; y: number; t: number } | null = null;
  private eyeRect: EyeRect | null = null;
  private refThumb: Uint8ClampedArray | null = null;
  private pendingThumb: Uint8ClampedArray | null = null;
  private canvas: HTMLCanvasElement | null = null;
  private ctx: CanvasRenderingContext2D | null = null;

  public stats = { inferences: 0, motionTriggers: 0, velocityHigh: 0, motionChecks: 0, motionMs: 0 };

  constructor(opts: Partial<AdaptiveRateOptions> = {}) {
    this.opts = { ...DEFAULT_ADAPTIVE, ...opts };
  }

  /** Called once per camera frame: should this frame go through the pipeline? */
  shouldRun(video: HTMLVideoElement, now: number): boolean {
    const sinceLast = now - this.lastInference;
    const highPeriod = this.opts.highHz > 0 ? 1000 / this.opts.highHz : 0;
    const lowPeriod = 1000 / this.opts.lowHz;

    if (now < this.movingUntil) {
      return sinceLast >= highPeriod && this.mark(now, null);
    }
    if (sinceLast >= lowPeriod) {
      return this.mark(now, this.opts.motionTrigger ? this.thumbnail(video) : null);
    }
    if (this.opts.motionTrigger && this.eyeRect && this.refThumb && sinceLast >= highPeriod) {
      const thumb = this.thumbnail(video);
      if (thumb && meanAbsDiff(thumb, this.refThumb) > this.opts.motionThreshold) {
        this.stats.motionTriggers++;
        this.movingUntil = now + this.opts.holdMs;
        return this.mark(now, thumb);
      }
    }
    return false;
  }

  /** Called with each gaze result. */
  onResult(x: number, y: number, open: boolean, eyeRect: EyeRect | null | undefined, now: number) {
    if (eyeRect) this.eyeRect = eyeRect;
    // The thumbnail taken when this frame was scheduled becomes the reference
    if (this.pendingThumb) {
      this.refThumb = this.pendingThumb;
      this.pendingThumb = null;
    }
    if (!open) {
      this.lastGaze = null;
      return;
    }
    if (this.lastGaze) {
      const dt = (now - this.lastGaze.t) / 1000;
      const v = dt > 0 ? Math.hypot(x - this.lastGaze.x, y - this.lastGaze.y) / dt : 0;
      if (v > this.opts.velocityThreshold) {
        this.stats.velocityHigh++;
        this.movingUntil = now + this.opts.holdMs;
      }
    }
    this.lastGaze = { x, y, t: now };
  }

  private mark(now: number, thumb: Uint8ClampedArray | null): true {
    this.lastInference = now;
    this.stats.inferences++;
    if (this.opts.motionTrigger) {
      this.pendingThumb = thumb ?? this.thumbnail(null);
    }
    return true;
  }

  private video: HTMLVideoElement | null = null;

  // Downsamples the eye region to a tiny grayscale thumbnail
  private thumbnail(video: HTMLVideoElement | null): Uint8ClampedArray | null {
    if (video) this.video = video;
    const v = this.video;
    if (!v || !this.eyeRect || v.readyState < 2) return null;
    const t0 = performance.now();
    if (!this.canvas) {
      this.canvas = document.createElement("canvas");
      this.canvas.width = THUMB_W;
      this.canvas.height = THUMB_H;
      this.ctx = this.canvas.getContext("2d", { willReadFrequently: true });
    }
    const [rx, ry, rw, rh] = this.eyeRect;
    const W = v.videoWidth, H = v.videoHeight;
    this.ctx!.drawImage(v, rx * W, ry * H, Math.max(1, rw * W), Math.max(1, rh * H), 0, 0, THUMB_W, THUMB_H);
    const rgba = this.ctx!.getImageData(0, 0, THUMB_W, THUMB_H).data;
    const grey = new Uint8ClampedArray(THUMB_W * THUMB_H);
    for (let i = 0, j = 0; j < grey.length; i += 4, j++) {
      grey[j] = (rgba[i] * 77 + rgba[i + 1] * 150 + rgba[i + 2] * 29) >> 8;
    }
    this.stats.motionChecks++;
    this.stats.motionMs += performance.now() - t0;
    return grey;
  }
}

function meanAbsDiff(a: Uint8ClampedArray, b: Uint8ClampedArray): number {
  let s = 0;
  for (let i = 0; i < a.length; i++) s += Math.abs(a[i] - b[i]);
  return s / a.length;
}

/** Bounding box of both eyes from MediaPipe face-mesh landmarks (normalized). */
export function eyeRectFromLandmarks(landmarks: { x: number; y: number }[]): EyeRect | null {
  // Eye corners and lids, both eyes
  const idx = [33, 133, 159, 145, 362, 263, 386, 374, 70, 300];
  if (!landmarks || landmarks.length < 400) return null;
  let x0 = 1, y0 = 1, x1 = 0, y1 = 0;
  for (const i of idx) {
    const p = landmarks[i];
    x0 = Math.min(x0, p.x); y0 = Math.min(y0, p.y);
    x1 = Math.max(x1, p.x); y1 = Math.max(y1, p.y);
  }
  const padX = (x1 - x0) * 0.1, padY = (y1 - y0) * 0.3;
  x0 = Math.max(0, x0 - padX); y0 = Math.max(0, y0 - padY);
  x1 = Math.min(1, x1 + padX); y1 = Math.min(1, y1 + padY);
  return [x0, y0, x1 - x0, y1 - y0];
}
