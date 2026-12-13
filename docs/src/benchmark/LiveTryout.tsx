import { useEffect, useRef, useState } from "react";
import { WebcamClient, WebEyeTrackProxy } from "webeyetrack";
import type { GazeResult } from "webeyetrack";
import { BASELINE, OPTIMIZED, ADAPTIVE, LANDMARK_RATES, ADAPTIVE_FLM5 } from "./variants";
import type { Variant } from "./variants";
import { collectDeviceInfo } from "./device";
import type { DeviceInfo } from "./device";

// Live try-out with the webcam: switch between the methods of the paper's
// Eye of the Typer table and watch their cost (CPU), speed and delay. Starts
// immediately without calibration; clicking anywhere adds a calibration point.
// CPU ms/s (main-thread capture + worker busy time) is the browser energy
// proxy validated against hardware counters; browsers expose no power reading.
const METHODS: { v: Variant; name: string }[] = [
  { v: BASELINE, name: "Original" },
  { v: OPTIMIZED, name: "+ implementation opt." },
  { v: ADAPTIVE, name: "+ gaze-aware" },
  { v: LANDMARK_RATES[3], name: "+ decoupled (5 Hz) + guard" },
  { v: ADAPTIVE_FLM5, name: "+ decoupled + gaze-aware" },
];

const MIN_CLICK_GAP_MS = 300;  // matches the tracker's click debounce
const WINDOW_SEC = 5;          // stats are averaged over the last few seconds
// Table 3 measurement: per method, skip the first seconds, then average over a fixed window
const T3_WARM_SEC = 5;
const T3_MEASURE_SEC = 20;
const IDX = { orig: 0, opt: 1, ours: METHODS.length - 1 };
const T3_ORDER = [IDX.ours, IDX.orig, IDX.opt];
const REFERENCE_SRC = `${import.meta.env.BASE_URL}bench/reference.mp4`;

interface Live {
  cpu: number; est: number; flm: number; cnn: number;
  latency: number | null;   // frame capture -> estimate available (ms)
  age: number | null;       // mean age of the displayed estimate (ms)
  workMs: number | null;    // CPU ms per estimate
}
interface Snap { t: number; main: number; busy: number; est: number; flm: number; cnn: number }
interface T3 { cpu: number; est: number }

const mean = (a: number[]) => (a.length ? a.reduce((x, y) => x + y, 0) / a.length : null);

export default function LiveTryout({ modelBaseUrl, onExit }: { modelBaseUrl: string; onExit: () => void }) {
  const [method, setMethod] = useState(() => {
    // ?method=<index>; without it, start with the proposed method (decoupled + gaze-aware)
    const q = new URLSearchParams(location.search).get("method");
    const m = q === null || q === "" ? NaN : Number(q);
    return Number.isInteger(m) && m >= 0 && m < METHODS.length ? m : IDX.ours;
  });
  const [status, setStatus] = useState("Loading… allow camera access.");
  const [gaze, setGaze] = useState<[number, number] | null>(null);
  const [live, setLive] = useState<Live | null>(null);
  const [clicks, setClicks] = useState(0);
  const [ring, setRing] = useState<{ x: number; y: number; k: number } | null>(null);
  const proxyRef = useRef<WebEyeTrackProxy | null>(null);
  const lastClick = useRef(0);
  const hasResult = useRef(false);
  // Input: the webcam, or the paper's reference video (?src= overrides both)
  const [useReference, setUseReference] = useState(() => new URLSearchParams(location.search).has("reference"));
  const [device, setDevice] = useState<DeviceInfo | null>(null);
  const [t3, setT3] = useState<Record<string, T3>>({});
  const [t3Input, setT3Input] = useState<string>("");
  const [queue, setQueue] = useState<number[]>([]);
  const [runKey, setRunKey] = useState(0);
  const [progress, setProgress] = useState<number | null>(null);  // seconds into the Table 3 window
  const measureStart = useRef<number | null>(null);

  useEffect(() => { collectDeviceInfo().then(setDevice); }, []);

  useEffect(() => {
    const variant = METHODS[method].v;
    setStatus(`Loading ${METHODS[method].name}… allow camera access.`);
    setLive(null);
    setGaze(null);
    setClicks(0);
    hasResult.current = false;
    const webcam = new WebcamClient("tryout-video");
    // ?src=<video url> replays a recording instead of the webcam (for testing)
    const src = new URLSearchParams(location.search).get("src") ?? (useReference ? REFERENCE_SRC : null);
    const inputName = src ? (src === REFERENCE_SRC ? "reference video" : "video file") : "webcam";
    const proxy = new WebEyeTrackProxy(webcam, { efficiency: variant.options, clickCalibration: false, modelBaseUrl,
                                                 ...(src ? { source: { type: "video" as const, src, loop: true } } : {}) });
    proxyRef.current = proxy;
    const video = () => document.getElementById("tryout-video") as HTMLVideoElement | null;

    // Delay: result timestamps are the frame's video time, so the camera clock
    // gives the age of an estimate without touching the tracker.
    let est = 0;
    let latestTs: number | null = null;
    let latencies: { t: number; v: number }[] = [];
    let ages: { t: number; v: number }[] = [];
    proxy.onGazeResults = (r: GazeResult) => {
      est++;
      hasResult.current = true;
      const now = video()?.currentTime;
      if (now !== undefined && typeof r.timestamp === "number") {
        latestTs = r.timestamp;
        // a looping video jumps back to 0: skip samples across the loop
        const v = (now - r.timestamp) * 1000;
        if (v >= 0 && v < 2000) latencies.push({ t: performance.now(), v });
      }
      if (r.gazeState === "open") setGaze([r.normPog[0] + 0.5, r.normPog[1] + 0.5]);
    };
    let raf = 0;
    const sampleAge = () => {
      const now = video()?.currentTime;
      if (now !== undefined && latestTs !== null) {
        const v = (now - latestTs) * 1000;
        if (v >= 0 && v < 2000) ages.push({ t: performance.now(), v });
      }
      raf = requestAnimationFrame(sampleAge);
    };

    let timer = 0;
    let disposed = false;
    const snaps: Snap[] = [];
    const all: Snap[] = [];   // every snapshot since start, for the Table 3 window
    let recorded = false;
    proxy.ready.then(() => {
      if (disposed) return;
      setStatus("Running. Click anywhere while looking at the cursor to calibrate (optional).");
      proxy.resetStats();
      measureStart.current = performance.now();
      raf = requestAnimationFrame(sampleAge);
      timer = window.setInterval(async () => {
        const w = await proxy.getWorkerStats();
        if (disposed) return;
        const c = webcam.stats;
        const t = performance.now();
        snaps.push({ t, main: c.captureMs + c.callbackMs + (c.gateMs ?? 0), busy: w.busyMs,
                     est, flm: w.faceLandmarkerCalls, cnn: w.gazeModelCalls });
        while (snaps.length > WINDOW_SEC + 1) snaps.shift();
        all.push(snaps[snaps.length - 1]);
        // Table 3: once per run, average from T3_WARM_SEC to T3_WARM_SEC + T3_MEASURE_SEC
        // (a calibration click restarts the window, since calibration costs CPU)
        const t0 = measureStart.current ?? t;
        const el = (t - t0) / 1000;
        if (!recorded) setProgress(Math.max(0, el - T3_WARM_SEC));
        if (!recorded && el >= T3_WARM_SEC + T3_MEASURE_SEC) {
          const a0 = all.find((s) => s.t - t0 >= T3_WARM_SEC * 1000);
          const b0 = all[all.length - 1];
          if (a0 && b0.t > a0.t) {
            const sec0 = (b0.t - a0.t) / 1000;
            recorded = true;
            setProgress(null);
            setT3((r) => ({ ...r, [variant.id]: { cpu: (b0.main - a0.main + b0.busy - a0.busy) / sec0, est: (b0.est - a0.est) / sec0 } }));
            setT3Input(inputName);
          }
        }
        latencies = latencies.filter((x) => t - x.t < WINDOW_SEC * 1000);
        ages = ages.filter((x) => t - x.t < WINDOW_SEC * 1000);
        if (snaps.length < 2) return;
        const a = snaps[0], b = snaps[snaps.length - 1], sec = (b.t - a.t) / 1000;
        const cpu = (b.main - a.main + b.busy - a.busy) / sec;
        const rate = (b.est - a.est) / sec;
        setLive({ cpu, est: rate, flm: (b.flm - a.flm) / sec, cnn: (b.cnn - a.cnn) / sec,
                  latency: mean(latencies.map((x) => x.v)), age: mean(ages.map((x) => x.v)),
                  workMs: rate > 0 ? cpu / rate : null });
      }, 1000);
    });
    return () => {
      disposed = true;
      window.clearInterval(timer);
      cancelAnimationFrame(raf);
      proxy.dispose();
    };
  }, [method, modelBaseUrl, useReference, runKey]);

  // "Measure for Table 3": run Ours, Original and Optimized in turn, one window each
  useEffect(() => {
    if (!queue.length || !t3[METHODS[queue[0]].v.id]) return;
    const rest = queue.slice(1);
    setQueue(rest);
    if (rest.length) setMethod(rest[0]);
  }, [t3, queue]);
  const measureTable3 = () => {
    setT3({});
    setQueue(T3_ORDER);
    setMethod(T3_ORDER[0]);
    setRunKey((k) => k + 1);
  };

  // Continuous click calibration: look at the cursor and click anywhere.
  const onBackgroundClick = (e: React.MouseEvent) => {
    const now = performance.now();
    if (now - lastClick.current < MIN_CLICK_GAP_MS || !hasResult.current) return;
    lastClick.current = now;
    proxyRef.current?.addCalibrationPoint(e.clientX / window.innerWidth - 0.5, e.clientY / window.innerHeight - 0.5);
    setClicks((n) => n + 1);
    measureStart.current = now;  // calibration costs CPU: restart the Table 3 window
    setRing({ x: e.clientX, y: e.clientY, k: now });
  };

  const fmt = (v: number | null | undefined, d = 0) => (v === null || v === undefined ? "…" : v.toFixed(d));

  return (
    <div className="fixed inset-0 z-50 bg-neutral-900 text-white select-none cursor-crosshair" onClick={onBackgroundClick}>
      <video id="tryout-video" autoPlay playsInline muted className="absolute bottom-2 right-2 w-40 opacity-60 pointer-events-none" />

      {gaze && (
        <div className="absolute h-6 w-6 -translate-x-1/2 -translate-y-1/2 rounded-full border-2 border-white bg-sky-400/70 pointer-events-none"
             style={{ left: `${gaze[0] * 100}%`, top: `${gaze[1] * 100}%` }} />
      )}
      {ring && (
        <div key={ring.k} className="absolute h-10 w-10 -translate-x-1/2 -translate-y-1/2 rounded-full border-2 border-red-400 animate-ping pointer-events-none"
             style={{ left: ring.x, top: ring.y }} />
      )}

      <div className="absolute top-3 left-1/2 -translate-x-1/2 w-[min(760px,96vw)] rounded-lg bg-neutral-800/90 p-3 text-sm grid gap-2 cursor-default"
           onClick={(e) => e.stopPropagation()}>
        <div className="flex flex-wrap gap-1">
          {METHODS.map((m, i) => (
            <button key={m.v.id} onClick={() => setMethod(i)}
              className={`rounded px-2 py-1 border ${i === method ? "bg-white text-black font-semibold" : "border-white/30 hover:bg-white/10"}`}>
              {m.name}
            </button>
          ))}
          <button className="rounded border border-white/30 px-3 py-1 ml-auto" onClick={onExit}>Exit</button>
        </div>
        <div className="text-white/70">{status}{clicks > 0 && ` Calibration clicks: ${clicks}.`}</div>
        <div className="grid grid-cols-3 sm:grid-cols-6 gap-2 text-center">
          <Stat label="CPU ms/s" hint="power proxy" value={fmt(live?.cpu)} />
          <Stat label="Estimates/s" hint="speed" value={fmt(live?.est, 1)} />
          <Stat label="CPU ms/estimate" hint="cost per PoG" value={fmt(live?.workMs, 1)} />
          <Stat label="Latency ms" hint="frame → PoG" value={fmt(live?.latency)} />
          <Stat label="PoG age ms" hint="mean, on screen" value={fmt(live?.age)} />
          <Stat label="Landmarks / gaze model" hint="runs per second" value={live ? `${fmt(live.flm, 0)} / ${fmt(live.cnn, 0)}` : "…"} />
        </div>
        <div className="text-xs text-white/50">
          Averaged over the last {WINDOW_SEC} s. CPU ms/s tracks measured power (r = 0.97); browsers do not expose power directly.
          PoG age includes the time between estimates, so it grows when gaze-aware inference lowers the rate during fixations.
          Switching methods restarts the tracker and clears its calibration.
        </div>
        <Table3Card t3={t3} device={device} input={t3Input} queue={queue} progress={progress}
                    methodName={METHODS[method].name} onMeasure={measureTable3}
                    useReference={useReference} onToggleInput={() => setUseReference((x) => !x)} />
      </div>
    </div>
  );
}

function Stat({ label, hint, value }: { label: string; hint: string; value: string }) {
  return (
    <div className="rounded bg-black/30 p-2">
      <div className="text-lg font-semibold tabular-nums">{value}</div>
      <div className="text-xs text-white/70">{label}</div>
      <div className="text-[10px] text-white/40">{hint}</div>
    </div>
  );
}

// Everything Table 3 needs for one device, on one screen for a photo.
function Table3Card({ t3, device, input, queue, progress, methodName, onMeasure, useReference, onToggleInput }: {
  t3: Record<string, T3>; device: DeviceInfo | null; input: string; queue: number[]; progress: number | null;
  methodName: string; onMeasure: () => void; useReference: boolean; onToggleInput: () => void;
}) {
  const get = (i: number) => t3[METHODS[i].v.id];
  const o = get(IDX.orig), p = get(IDX.opt), u = get(IDX.ours);
  const f = (v: number | undefined, d = 0) => (v === undefined ? "–" : v.toFixed(d));
  const red = o && u ? (((o.cpu - u.cpu) / o.cpu) * 100).toFixed(0) : undefined;
  const busy = queue.length > 0;
  return (
    <div className="rounded bg-black/40 p-2 grid gap-2">
      <div className="flex flex-wrap items-center gap-2">
        <span className="font-semibold">Table 3</span>
        <button className="rounded border border-white/30 px-2 py-0.5 disabled:opacity-40" disabled={busy} onClick={onMeasure}>
          {busy ? "Measuring…" : `Measure for Table 3 (~${Math.ceil((3 * (T3_WARM_SEC + T3_MEASURE_SEC + 8)) / 60)} min)`}
        </button>
        <label className="flex items-center gap-1 text-xs text-white/70">
          <input type="checkbox" checked={useReference} disabled={busy} onChange={onToggleInput} />
          use the reference video instead of the webcam
        </label>
        <span className="text-xs text-white/60 ml-auto">
          {progress !== null ? `${methodName}: ${progress < 0.5 ? "warming up" : `${Math.min(T3_MEASURE_SEC, Math.round(progress))}/${T3_MEASURE_SEC} s`}` : ""}
        </span>
      </div>
      <table className="w-full text-center tabular-nums text-sm">
        <thead className="text-xs text-white/60">
          <tr><th></th><th colSpan={3}>CPU ms/s ↓</th><th>Δ% ↓</th><th colSpan={2}>PoG/s</th></tr>
          <tr><th></th><th>Orig.</th><th>Opt.</th><th>Ours</th><th></th><th>Orig.</th><th>Ours</th></tr>
        </thead>
        <tbody>
          <tr className="text-base font-semibold">
            <td></td><td>{f(o?.cpu)}</td><td>{f(p?.cpu)}</td><td>{f(u?.cpu)}</td>
            <td>{red === undefined ? "–" : `-${red}`}</td><td>{f(o?.est, 1)}</td><td>{f(u?.est, 1)}</td>
          </tr>
        </tbody>
      </table>
      <div className="text-[11px] text-white/60 leading-snug">
        {device ? `${device.browser} · ${device.os}${device.model ? ` · ${device.model}` : ""} · ${device.cpuThreads ?? "?"} threads · GPU: ${device.gpu} · screen ${device.screen}` : "…"}
        {input && ` · input: ${input}`} · {T3_MEASURE_SEC} s per method after {T3_WARM_SEC} s warm-up · build {device?.buildHash ?? "?"} · {new Date().toLocaleString()}
      </div>
    </div>
  );
}
