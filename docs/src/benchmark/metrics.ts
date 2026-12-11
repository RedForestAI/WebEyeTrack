import { STAGES } from "./runner";
import type { GazeSample, Stage, VariantRun, PressureState } from "./runner";

export interface VariantSummary {
  id: string;
  label: string;
  error?: string;
  initSec: number;
  inputFps: number;        // frames the video presented per second
  ticksPerSec: number;     // scheduler callbacks per second (main thread)
  capturesPerSec: number;  // frame captures per second (main thread)
  outputFps: number;       // gaze results per second
  droppedPerSec: number;   // frames sent to the worker but dropped there
  mainMsPerSec: number;    // main-thread capture + hand-off time per second
  workerBusyPct: number;   // share of wall time the worker spent in step()
  cpuMsPerSec: number;     // mainMsPerSec + worker busy ms per second
  msPerResult: number;     // CPU ms per gaze result (main + worker)
  stageMean: Record<Stage, number>;
  totalP95: number;
  facePct: number;
  tensorGrowth: number;
  pressureMax: PressureState | "n/a";
  longFrameMsPerSec: number;
  fidelityMean: number | null; // mean displayed-gaze distance to baseline, % of screen
  fidelityP95: number | null;
  samples: number;
  // Hardware-independent work per second
  flmPerSec: number;        // face-landmark model runs
  gazePerSec: number;       // gaze CNN runs
  readbackMBps: number;     // GPU->CPU pixel copies (main + worker + motion check)
  warpMpixPerSec: number;   // CPU eye-patch warp/crop output pixels (millions)
  targetErr: number | null;     // displayed-gaze error to the on-screen target, % of screen
  targetErrP95: number | null;
  motionTriggers: number;
  wallStart: string;
  wallEnd: string;
}

const mean = (a: number[]) => (a.length ? a.reduce((s, v) => s + v, 0) / a.length : 0);
const percentile = (a: number[], p: number) => {
  if (!a.length) return 0;
  const s = [...a].sort((x, y) => x - y);
  return s[Math.min(s.length - 1, Math.floor(p * s.length))];
};

const PRESSURE_ORDER: PressureState[] = ["nominal", "fair", "serious", "critical"];

export interface Target { start: number; end: number; x: number; y: number }

const GRID_HZ = 30;
const MAX_AGE_S = 0.5;   // a displayed gaze older than this counts as missing
const SETTLE_S = 0.8;    // ignore the saccade onto each new target

// The gaze the app would be displaying at video time t: the latest result
// whose frame is at or before t (results are held until the next one).
function makeHeld(samples: GazeSample[]) {
  const s = [...samples].sort((a, b) => a.mediaTime - b.mediaTime);
  const times = s.map((x) => x.mediaTime);
  return (t: number): GazeSample | null => {
    let lo = 0, hi = times.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (times[mid] <= t) lo = mid + 1; else hi = mid;
    }
    const i = lo - 1;
    if (i < 0 || t - times[i] > MAX_AGE_S) return null;
    return s[i].open && s[i].face ? s[i] : null;
  };
}

function videoGrid(samples: GazeSample[], targets?: Target[]): number[] {
  const end = targets?.length ? targets[targets.length - 1].end : Math.max(0, ...samples.map((s) => s.mediaTime));
  const n = Math.floor(end * GRID_HZ);
  return Array.from({ length: n }, (_, i) => i / GRID_HZ);
}

// Distance between a run's displayed gaze and the reference run's displayed
// gaze over the video timeline, in % of the screen.
function fidelity(run: GazeSample[], ref: GazeSample[], targets?: Target[]): number[] {
  const a = makeHeld(run), b = makeHeld(ref);
  const out: number[] = [];
  for (const t of videoGrid(ref, targets)) {
    const p = a(t), q = b(t);
    if (p && q) out.push(Math.hypot(p.x - q.x, p.y - q.y) * 100);
  }
  return out;
}

// Least-squares affine map from gaze to target (a post-hoc calibration, the
// same for every variant), then the error of the displayed gaze to the
// on-screen target, in % of the screen.
function targetError(run: GazeSample[], targets: Target[]): number[] {
  const held = makeHeld(run);
  const pairs: [number, number, number, number][] = [];
  for (const t of videoGrid(run, targets)) {
    const tg = targets.find((g) => t >= g.start + SETTLE_S && t < g.end);
    const g = tg && held(t);
    if (tg && g) pairs.push([g.x, g.y, tg.x - 0.5, tg.y - 0.5]);
  }
  if (pairs.length < 10) return [];
  // Normal equations for [x y 1] * M = [tx ty]
  const A = [[0, 0, 0], [0, 0, 0], [0, 0, 0]];
  const B = [[0, 0], [0, 0], [0, 0]];
  for (const [x, y, tx, ty] of pairs) {
    const r = [x, y, 1];
    for (let i = 0; i < 3; i++) {
      for (let j = 0; j < 3; j++) A[i][j] += r[i] * r[j];
      B[i][0] += r[i] * tx;
      B[i][1] += r[i] * ty;
    }
  }
  const M = solve3(A, B);
  if (!M) return [];
  return pairs.map(([x, y, tx, ty]) => {
    const px = x * M[0][0] + y * M[1][0] + M[2][0];
    const py = x * M[0][1] + y * M[1][1] + M[2][1];
    return Math.hypot(px - tx, py - ty) * 100;
  });
}

function solve3(A: number[][], B: number[][]): number[][] | null {
  // Gauss-Jordan on [A | B]
  const m = A.map((row, i) => [...row, ...B[i]]);
  for (let c = 0; c < 3; c++) {
    let p = c;
    for (let r = c + 1; r < 3; r++) if (Math.abs(m[r][c]) > Math.abs(m[p][c])) p = r;
    if (Math.abs(m[p][c]) < 1e-12) return null;
    [m[c], m[p]] = [m[p], m[c]];
    for (let r = 0; r < 3; r++) {
      if (r === c) continue;
      const f = m[r][c] / m[c][c];
      for (let k = c; k < 5; k++) m[r][k] -= f * m[c][k];
    }
  }
  return m.map((row, i) => [row[3] / m[i][i], row[4] / m[i][i]]);
}

export function summarize(run: VariantRun, reference?: VariantRun, targets?: Target[]): VariantSummary {
  const sec = run.windowSec || 1;
  const mainMs = run.capture.captureMs + run.capture.callbackMs + (run.capture.gateMs ?? 0);
  const stageMean = Object.fromEntries(STAGES.map((s) => [s, mean(run.stageMs[s])])) as Record<Stage, number>;
  const fid = reference && reference !== run ? fidelity(run.samples, reference.samples, targets) : [];
  const acc = targets?.length ? targetError(run.samples, targets) : [];
  const seen = PRESSURE_ORDER.filter((p) => run.pressure[p] > 0);
  return {
    id: run.variant.id,
    label: run.variant.label,
    error: run.error,
    initSec: run.initMs / 1000,
    inputFps: run.videoFrames / sec,
    ticksPerSec: run.capture.ticks / sec,
    capturesPerSec: run.capture.captures / sec,
    outputFps: run.samples.length / sec,
    droppedPerSec: run.worker.dropped / sec,
    mainMsPerSec: mainMs / sec,
    workerBusyPct: (run.worker.busyMs / (sec * 1000)) * 100,
    cpuMsPerSec: (mainMs + run.worker.busyMs) / sec,
    msPerResult: run.samples.length ? (mainMs + run.worker.busyMs) / run.samples.length : 0,
    stageMean,
    totalP95: percentile(run.stageMs.total, 0.95),
    facePct: run.samples.length ? (run.samples.filter((s) => s.face).length / run.samples.length) * 100 : 0,
    tensorGrowth: run.worker.numTensors - run.tensorsAtStart,
    pressureMax: seen.length ? seen[seen.length - 1] : "n/a",
    longFrameMsPerSec: run.longFrameMs / sec,
    fidelityMean: reference && reference !== run ? (fid.length ? mean(fid) : null) : null,
    fidelityP95: reference && reference !== run ? (fid.length ? percentile(fid, 0.95) : null) : null,
    samples: run.samples.length,
    flmPerSec: (run.worker.faceLandmarkerCalls ?? 0) / sec,
    gazePerSec: (run.worker.gazeModelCalls ?? 0) / sec,
    readbackMBps: ((run.capture.readbackBytes ?? 0) + (run.worker.readbackBytes ?? 0) + (run.proxy.motionBytes ?? 0)) / sec / 1e6,
    warpMpixPerSec: (run.worker.warpPixels ?? 0) / sec / 1e6,
    targetErr: acc.length ? mean(acc) : null,
    targetErrP95: acc.length ? percentile(acc, 0.95) : null,
    motionTriggers: run.proxy.motionTriggers ?? 0,
    wallStart: run.wallStart,
    wallEnd: run.wallEnd,
  };
}
