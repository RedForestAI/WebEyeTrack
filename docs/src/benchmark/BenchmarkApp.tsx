import { useCallback, useEffect, useRef, useState } from "react";
import { collectDeviceInfo } from "./device";
import type { DeviceInfo } from "./device";
import { variantPlan, BASELINE, OPTIMIZED } from "./variants";
import type { PlanMode } from "./variants";
import { runVariant } from "./runner";
import type { VariantRun } from "./runner";
import { summarize } from "./metrics";
import type { VariantSummary, Target } from "./metrics";
import LiveTest from "./LiveTest";
import LiveTryout from "./LiveTryout";
import type { LiveResult } from "./LiveTest";
import Recorder from "./Recorder";
import type { RecordedClip } from "./Recorder";
import Summary from "./Summary";
import { WEBGAZER, runWebGazer } from "./webgazer";
import { REFERENCES, runReference } from "./references";
import type { Click } from "./webgazer";

const BASE = import.meta.env.BASE_URL; // e.g. /WebEyeTrack/
const REFERENCE_CLIP = `${BASE}bench/reference.mp4`;
const REFERENCE_TARGETS = `${BASE}bench/reference.targets.json`;

type Mode = PlanMode;
const TIMING: Record<Mode, { warmupSec: number; measureSec: number; cooldownSec: number }> = {
  quick: { warmupSec: 5, measureSec: 20, cooldownSec: 5 },
  full: { warmupSec: 5, measureSec: 30, cooldownSec: 10 },
  rates: { warmupSec: 5, measureSec: 30, cooldownSec: 10 },
  ablation: { warmupSec: 5, measureSec: 30, cooldownSec: 10 },
  eot: { warmupSec: 3, measureSec: 40, cooldownSec: 10 }, // measureSec: clip length
};

// Eye of the Typer clip (?eot=P_01): bench/eot/<id>.mp4 plus <id>.json with the
// calibration clicks and the clip length. These files are local only.
interface EotMeta { id: string; duration: number; clicks: Click[] }

function shufflePlan<T extends { id: string }>(plan: T[], seed: number): T[] {
  let x = seed >>> 0 || 1;
  const rand = () => ((x = (Math.imul(x ^ (x >>> 15), 0x2c1b3c6d) + 0x6d2b79f5) >>> 0) / 4294967296);
  const last = plan[plan.length - 1];
  const body = plan.slice(0, -1);
  for (let i = body.length - 1; i > 0; i--) {
    const j = Math.floor(rand() * (i + 1));
    [body[i], body[j]] = [body[j], body[i]];
  }
  return [...body, last];
}

export interface ClipInfo {
  src: string;
  kind: "reference" | "local";
}

export interface BenchmarkReport {
  runId: string;
  device: DeviceInfo;
  mode: Mode;
  seed?: number;           // variant-order shuffle seed (?seed=), if any
  eot?: string;            // Eye of the Typer clip id (?eot=), if any
  clip: ClipInfo["kind"];
  replay: VariantSummary[];
  live: LiveResult[];
  // Window with the clip playing but no tracker, to subtract idle power
  idle?: { wallStart: string; wallEnd: string };
  // Second idle window after the last variant: a check that idle power did not drift
  idleEnd?: { wallStart: string; wallEnd: string };
  raw?: VariantRun[];
}

const randomId = () => Math.random().toString(36).slice(2, 7).toUpperCase();

export default function BenchmarkApp() {
  const [device, setDevice] = useState<DeviceInfo | null>(null);
  const [label, setLabel] = useState("");
  const [diag, setDiag] = useState("");
  const [mode, setMode] = useState<Mode>("full");
  const [doLive, setDoLive] = useState(true);
  const [clip, setClip] = useState<ClipInfo | null>(null);
  const [recording, setRecording] = useState(false);
  const [tryout, setTryout] = useState(() => new URLSearchParams(location.search).has("try"));
  const [recorded, setRecorded] = useState<RecordedClip | null>(null);
  const [stage, setStage] = useState<"setup" | "replay" | "live" | "summary">("setup");
  const [progress, setProgress] = useState({ variant: "", index: 0, total: 0, fraction: 0, phase: "" });
  const [report, setReport] = useState<BenchmarkReport | null>(null);
  const [liveQueue, setLiveQueue] = useState<typeof BASELINE[]>([]);
  const abortRef = useRef<AbortController | null>(null);
  const [targets, setTargets] = useState<Target[] | null>(null);
  const [eot, setEot] = useState<EotMeta | null>(null);

  useEffect(() => {
    collectDeviceInfo().then(setDevice);
    const eotId = new URLSearchParams(location.search).get("eot");
    if (eotId) {
      fetch(`${BASE}bench/eot/${eotId}.json`)
        .then((r) => r.json())
        .then((m: EotMeta) => {
          setEot({ ...m, id: eotId });
          setClip({ src: `${BASE}bench/eot/${eotId}.mp4`, kind: "local" });
          setMode("eot");
        })
        .catch(() => undefined);
      return;
    }
    // ?clip=<url> overrides the clip (e.g. to test with another recording)
    const override = new URLSearchParams(location.search).get("clip");
    if (override) {
      setClip({ src: override, kind: "local" });
      return;
    }
    // Use the shared reference clip (and its gaze targets) when deployed
    fetch(REFERENCE_CLIP, { method: "HEAD" })
      .then((r) => r.ok && (r.headers.get("content-type") ?? "").startsWith("video") && setClip({ src: REFERENCE_CLIP, kind: "reference" }))
      .catch(() => undefined);
    fetch(REFERENCE_TARGETS)
      .then((r) => (r.ok ? r.json() : null))
      .then((t) => Array.isArray(t) && setTargets(t))
      .catch(() => undefined);
  }, []);

  const deviceWithInputs = (): DeviceInfo => ({
    ...(device as DeviceInfo),
    label,
    screenDiagonalIn: diag ? Number(diag) : null,
    timestamp: new Date().toISOString(),
  });

  const start = async () => {
    if (!clip || !device) return;
    // ?seed=<n> shuffles the variant order (the repeated baseline stays last as
    // a drift check), so repetitions don't favour whichever variant runs first.
    const seed = Number(new URLSearchParams(location.search).get("seed"));
    let plan = seed > 0 ? shufflePlan(variantPlan(mode), seed) : variantPlan(mode);
    // WebGazer runs last so that its main-thread TF.js cannot affect the others.
    if (mode === "eot") plan = [...plan, WEBGAZER];
    // ?plan=refs: only the reference workloads (background-blur model, video playback)
    if (mode === "eot" && new URLSearchParams(location.search).get("plan") === "refs") {
      plan = seed > 0 && seed % 2 === 0 ? [...REFERENCES].reverse() : [...REFERENCES];
    }
    // ?measure=<s> shortens every window (for smoke tests only)
    const shortSec = Number(new URLSearchParams(location.search).get("measure"));
    const timing = shortSec > 0
      ? { warmupSec: 2, measureSec: shortSec, cooldownSec: 1 }
      : mode === "eot" && eot
        ? { ...TIMING.eot, measureSec: Math.ceil(eot.duration) }
        : TIMING[mode];
    const runs: VariantRun[] = [];
    const abort = new AbortController();
    abortRef.current = abort;
    setStage("replay");

    // Priming run, discarded: the first tracker in a page pays one-time costs
    // (shader compilation, JIT, model download) that would inflate whichever
    // variant happened to run first.
    setProgress({ variant: "Priming (not measured)", index: 0, total: plan.length, fraction: 0, phase: "starting" });
    try {
      await runVariant(plan[0], {
        videoElementId: "replay-video",
        videoSrc: clip.src,
        modelBaseUrl: BASE,
        warmupSec: 1,
        measureSec: Math.min(10, timing.measureSec),
        signal: abort.signal,
        onProgress: (fraction, phase) => setProgress((p) => ({ ...p, fraction, phase })),
      });
    } catch (e) {
      if ((e as DOMException).name === "AbortError") { setStage("setup"); return; }
    }

    // Idle window: same clip playing, no tracker (reference for power logs)
    const measureIdle = async (label: string): Promise<BenchmarkReport["idle"]> => {
      try {
        setProgress({ variant: label, index: 0, total: plan.length, fraction: 0, phase: "measuring" });
        const video = document.getElementById("replay-video") as HTMLVideoElement;
        video.src = clip.src;
        video.loop = true;
        await video.play();
        await new Promise((r) => setTimeout(r, timing.cooldownSec * 1000));
        const wallStart = new Date().toISOString();
        await new Promise((r) => setTimeout(r, Math.min(20, timing.measureSec) * 1000));
        const w = { wallStart, wallEnd: new Date().toISOString() };
        video.pause();
        return w;
      } catch {
        return undefined;
      }
    };
    const idle = await measureIdle("Idle (clip only)");

    for (let i = 0; i < plan.length; i++) {
      const v = plan[i];
      setProgress({ variant: v.label, index: i + 1, total: plan.length, fraction: 0, phase: "starting" });
      try {
        const cfg = {
          videoElementId: "replay-video",
          videoSrc: clip.src,
          modelBaseUrl: BASE,
          warmupSec: timing.warmupSec,
          measureSec: timing.measureSec,
          signal: abort.signal,
          onProgress: (fraction: number, phase: string) => setProgress((p) => ({ ...p, fraction, phase })),
        };
        const run = v.id === WEBGAZER.id
          ? await runWebGazer({ ...cfg, clicks: eot?.clicks })
          : REFERENCES.some((r) => r.id === v.id)
            ? await runReference(v, cfg)
            : await runVariant(v, cfg);
        runs.push(run);
      } catch (e) {
        if ((e as DOMException).name === "AbortError") break;
        runs.push({ variant: v, error: String(e) } as VariantRun);
      }
      if (i + 1 < plan.length) {
        setProgress((p) => ({ ...p, phase: "cooling down", fraction: 1 }));
        await new Promise((r) => setTimeout(r, timing.cooldownSec * 1000));
      }
    }

    let idleEnd: BenchmarkReport["idleEnd"];
    if (!abort.signal.aborted) {
      await new Promise((r) => setTimeout(r, timing.cooldownSec * 1000));
      idleEnd = await measureIdle("Idle again (clip only)");
    }

    const reference = runs.find((r) => r.variant.id === "baseline" && !r.error);
    const replay = runs.map((r) =>
      r.error
        ? ({ id: r.variant.id, label: r.variant.label, error: r.error } as VariantSummary)
        : summarize(r, reference, targets ?? undefined),
    );
    const rep: BenchmarkReport = {
      runId: randomId(),
      device: deviceWithInputs(),
      mode,
      seed: seed > 0 ? seed : undefined,
      eot: eot?.id,
      clip: clip.kind,
      replay,
      live: [],
      idle,
      idleEnd,
      raw: runs,
    };
    setReport(rep);
    saveLocal(rep);
    if (doLive && !abort.signal.aborted) {
      setLiveQueue([BASELINE, OPTIMIZED]);
      setStage("live");
    } else {
      setStage("summary");
    }
  };

  const onLiveDone = useCallback((r: LiveResult) => {
    setReport((rep) => {
      if (!rep) return rep;
      const next = { ...rep, live: [...rep.live, r] };
      saveLocal(next);
      return next;
    });
    setLiveQueue((q) => {
      const rest = q.slice(1);
      if (!rest.length) setStage("summary");
      return rest;
    });
  }, []);

  const onRecorded = useCallback((c: RecordedClip) => {
    setRecorded(c);
    setTargets(c.trajectory);
    setRecording(false);
    setClip({ src: c.url, kind: "local" });
  }, []);

  if (tryout) return <LiveTryout modelBaseUrl={BASE} onExit={() => setTryout(false)} />;
  if (recording) return <Recorder onDone={onRecorded} onCancel={() => setRecording(false)} />;

  if (stage === "live" && liveQueue.length) {
    return (
      <LiveTest
        key={liveQueue[0].id}
        variant={liveQueue[0]}
        modelBaseUrl={BASE}
        screenDiagonalIn={diag ? Number(diag) : null}
        onDone={onLiveDone}
      />
    );
  }

  if (stage === "summary" && report) {
    return <Summary report={report} onRestart={() => { setReport(null); setStage("setup"); }} />;
  }

  return (
    <div className="min-h-screen bg-white text-neutral-900 p-4 md:p-8 font-sans">
      <h1 className="text-2xl font-semibold">WebEyeTrack energy benchmark</h1>
      <p className="text-sm text-neutral-600 mt-1">
        Runs the same face recording through each version of the eye tracker and measures how much work each one does.
        Keep the page visible and the device idle while it runs.
      </p>
      <button className="mt-3 rounded border px-3 py-1 text-sm" onClick={() => setTryout(true)}>
        Try the methods live with your webcam
      </button>

      {stage === "replay" ? (
        <div className="mt-6 space-y-3">
          <div className="text-lg">
            {progress.variant} <span className="text-neutral-500">({progress.index}/{progress.total})</span> · {progress.phase}
          </div>
          <div className="h-2 w-full max-w-xl bg-neutral-200 rounded">
            <div className="h-2 bg-emerald-500 rounded" style={{ width: `${progress.fraction * 100}%` }} />
          </div>
          <button className="rounded border px-3 py-1 text-sm" onClick={() => abortRef.current?.abort()}>
            Stop
          </button>
        </div>
      ) : (
        <div className="mt-6 grid gap-4 max-w-xl">
          <label className="grid gap-1 text-sm">
            Device label (from the store tag, e.g. "Lenovo IdeaPad Slim 5 14AHP9")
            <input className="border rounded px-2 py-1" value={label} onChange={(e) => setLabel(e.target.value)} />
          </label>
          <label className="grid gap-1 text-sm">
            Screen size in inches (optional, for errors in cm)
            <input className="border rounded px-2 py-1 w-32" inputMode="decimal" value={diag} onChange={(e) => setDiag(e.target.value)} />
          </label>
          <div className="text-sm grid gap-1">
            Length
            <label className="flex gap-2"><input type="radio" checked={mode === "quick"} onChange={() => setMode("quick")} />
              Quick: baseline, optimized, adaptive, landmarks at 5 Hz, baseline again (~3 min)</label>
            <label className="flex gap-2"><input type="radio" checked={mode === "rates"} onChange={() => setMode("rates")} />
              Rates: inference-rate strategies only (~8 min)</label>
            <label className="flex gap-2"><input type="radio" checked={mode === "ablation"} onChange={() => setMode("ablation")} />
              Ablation: each optimization on its own (~8 min)</label>
            {eot && (
              <label className="flex gap-2"><input type="radio" checked={mode === "eot"} onChange={() => setMode("eot")} />
                EoT: Eye of the Typer clip {eot.id}, five WebEyeTrack versions and WebGazer (~6 min)</label>
            )}
            <label className="flex gap-2"><input type="radio" checked={mode === "full"} onChange={() => setMode("full")} />
              Full: every optimization on its own too (~14 min)</label>
          </div>
          <label className="flex gap-2 text-sm">
            <input type="checkbox" checked={doLive} onChange={(e) => setDoLive(e.target.checked)} />
            Then run the live accuracy test with the webcam (~2 min, needs a person)
          </label>

          <div className="text-sm border rounded p-3 bg-neutral-50">
            {clip?.kind === "reference" && "Using the shared reference recording."}
            {clip?.kind === "local" && "Using the clip recorded on this device (not comparable across devices)."}
            {!clip && "The shared reference recording was not found. Record a 30 s clip to run the benchmark."}
            <div className="mt-2 flex gap-2 flex-wrap">
              <button className="rounded border px-3 py-1" onClick={() => setRecording(true)}>
                {clip ? "Record a new clip" : "Record a clip"}
              </button>
              {recorded && (
                <a
                  className="rounded border px-3 py-1"
                  href={recorded.url}
                  download={`reference.${recorded.mimeType.includes("mp4") ? "mp4" : "webm"}`}
                >
                  Download clip
                </a>
              )}
              {recorded && (
                <a
                  className="rounded border px-3 py-1"
                  href={URL.createObjectURL(new Blob([JSON.stringify(recorded.trajectory, null, 2)], { type: "application/json" }))}
                  download="reference.targets.json"
                >
                  Download targets
                </a>
              )}
            </div>
          </div>

          <button
            disabled={!clip || !device}
            onClick={start}
            className="rounded bg-emerald-600 disabled:bg-neutral-300 text-white px-4 py-2 font-medium"
          >
            Start benchmark
          </button>
          <PastRuns onOpen={(r) => { setReport(r); setStage("summary"); }} />
        </div>
      )}

      {/* Replay target. It stays in the layout (small) so the browser keeps decoding frames at full rate. */}
      <video id="replay-video" muted playsInline className="mt-6 w-48 rounded" hidden={stage !== "replay"} />
    </div>
  );
}

const STORE_KEY = "webeyetrack-bench-runs";

function saveLocal(rep: BenchmarkReport) {
  try {
    const { raw, ...slim } = rep;
    // ?samples=1 keeps each variant's gaze samples (for plotting traces)
    const keepSamples = new URLSearchParams(location.search).get("samples") === "1";
    const stored = keepSamples && raw
      ? { ...slim, samples: Object.fromEntries(raw.map((r) => [r.variant.id, r.samples])) }
      : slim;
    const all: BenchmarkReport[] = JSON.parse(localStorage.getItem(STORE_KEY) ?? "[]");
    const rest = all.filter((r) => r.runId !== rep.runId);
    localStorage.setItem(STORE_KEY, JSON.stringify([stored, ...rest].slice(0, keepSamples ? 1 : 20)));
  } catch {
    /* storage full or unavailable */
  }
}

function PastRuns({ onOpen }: { onOpen: (r: BenchmarkReport) => void }) {
  const [runs] = useState<BenchmarkReport[]>(() => {
    try { return JSON.parse(localStorage.getItem(STORE_KEY) ?? "[]"); } catch { return []; }
  });
  if (!runs.length) return null;
  return (
    <div className="text-sm">
      <div className="text-neutral-600">Previous runs on this device</div>
      <ul className="mt-1 space-y-1">
        {runs.map((r) => (
          <li key={r.runId}>
            <button className="underline" onClick={() => onOpen(r)}>
              {r.runId} · {r.device.label || r.device.model || "device"} · {new Date(r.device.timestamp).toLocaleString()}
            </button>
          </li>
        ))}
      </ul>
    </div>
  );
}
