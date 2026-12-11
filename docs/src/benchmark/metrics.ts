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
  fidelityMean: number | null; // mean gaze distance to baseline, % of screen
  fidelityP95: number | null;
  samples: number;
}

const mean = (a: number[]) => (a.length ? a.reduce((s, v) => s + v, 0) / a.length : 0);
const percentile = (a: number[], p: number) => {
  if (!a.length) return 0;
  const s = [...a].sort((x, y) => x - y);
  return s[Math.min(s.length - 1, Math.floor(p * s.length))];
};

const PRESSURE_ORDER: PressureState[] = ["nominal", "fair", "serious", "critical"];

// Distance between a run's gaze and the reference run's gaze at the same video
// time. Only frames where both have an open-eye prediction are compared.
function fidelity(run: GazeSample[], ref: GazeSample[]): number[] {
  const r = ref.filter((s) => s.open && s.face).sort((a, b) => a.mediaTime - b.mediaTime);
  if (!r.length) return [];
  const times = r.map((s) => s.mediaTime);
  const out: number[] = [];
  for (const s of run) {
    if (!s.open || !s.face) continue;
    // binary search for the nearest reference sample in video time
    let lo = 0, hi = times.length - 1;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (times[mid] < s.mediaTime) lo = mid + 1; else hi = mid;
    }
    let best = lo;
    if (lo > 0 && Math.abs(times[lo - 1] - s.mediaTime) < Math.abs(times[lo] - s.mediaTime)) best = lo - 1;
    if (Math.abs(times[best] - s.mediaTime) > 0.05) continue; // no reference within 50 ms
    out.push(Math.hypot(s.x - r[best].x, s.y - r[best].y) * 100);
  }
  return out;
}

export function summarize(run: VariantRun, reference?: VariantRun): VariantSummary {
  const sec = run.windowSec || 1;
  const mainMs = run.capture.captureMs + run.capture.callbackMs;
  const stageMean = Object.fromEntries(STAGES.map((s) => [s, mean(run.stageMs[s])])) as Record<Stage, number>;
  const fid = reference && reference !== run ? fidelity(run.samples, reference.samples) : [];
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
  };
}
