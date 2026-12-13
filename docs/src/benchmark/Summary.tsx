import type { BenchmarkReport } from "./BenchmarkApp";
import type { VariantSummary } from "./metrics";

const f = (v: number | null | undefined, d = 1) =>
  v === null || v === undefined || Number.isNaN(v) ? "–" : v.toFixed(d);

function vsBaseline(s: VariantSummary, base?: VariantSummary): string {
  if (!base || s.id === base.id || !base.cpuMsPerSec || s.error) return "";
  const pct = ((s.cpuMsPerSec - base.cpuMsPerSec) / base.cpuMsPerSec) * 100;
  return `${pct > 0 ? "+" : ""}${pct.toFixed(0)}%`;
}

export default function Summary({ report, onRestart }: { report: BenchmarkReport; onRestart: () => void }) {
  const d = report.device;
  const base = report.replay.find((r) => r.id === "baseline" && !r.error);
  const deviceRows: [string, string][] = [
    ["Device", d.label || "(not entered)"],
    ["Model", d.model || "–"],
    ["OS", d.os],
    ["Browser", d.browser],
    ["CPU threads / RAM", `${d.cpuThreads ?? "?"} / ${d.memoryGB ? `${d.memoryGB} GB+` : "?"}`],
    ["GPU", d.gpu],
    ["WebGPU", d.webgpu],
    ["Screen", `${d.screen}${d.screenDiagonalIn ? ` · ${d.screenDiagonalIn}"` : ""} · viewport ${d.viewport}`],
    ["Battery", d.battery],
    ["Arch / mobile", `${d.architecture || "?"} / ${d.mobile === null ? "?" : d.mobile ? "yes" : "no"}`],
  ];

  const json = JSON.stringify({ ...report, raw: undefined }, null, 2);

  return (
    <div className="min-h-screen bg-white text-neutral-900 p-3 font-mono text-[11px] leading-tight">
      <div className="flex flex-wrap items-baseline gap-x-4 text-sm">
        <span className="font-bold">WebEyeTrack energy benchmark</span>
        <span>run {report.runId}</span>
        <span>build {d.buildHash}</span>
        <span>{new Date(d.timestamp).toLocaleString()} ({d.timezone})</span>
        <span>{report.mode} · clip: {report.clip}</span>
      </div>

      <table className="mt-2 border-collapse">
        <tbody>
          {deviceRows.map(([k, v]) => (
            <tr key={k}>
              <td className="pr-3 text-neutral-500 align-top whitespace-nowrap">{k}</td>
              <td className="break-all">{v}</td>
            </tr>
          ))}
        </tbody>
      </table>

      <div className="mt-3 overflow-x-auto">
        <table className="border-collapse">
          <thead>
            <tr className="border-b border-neutral-400 text-left">
              {[
                "variant", "out fps", "in fps", "ticks/s", "CPU ms/s", "vs base", "main ms/s", "worker %", "ms/result",
                "FLM/s", "CNN/s", "reuse%", "guard/s", "RB MB/s", "warp Mpx/s",
                "FLM", "prep", "gaze", "gpuRd", "tot", "p95", "face%", "Δgaze", "Δp95", "err", "err95", "lag s", "lag90", "press", "LoAF", "tens+", "init s",
              ].map((h) => <th key={h} className="px-1.5 py-0.5 font-semibold whitespace-nowrap">{h}</th>)}
            </tr>
          </thead>
          <tbody>
            {report.replay.map((s) =>
              s.error ? (
                <tr key={s.id} className="border-b border-neutral-200">
                  <td className="px-1.5">{s.label}</td>
                  <td colSpan={31} className="px-1.5 text-red-600">{s.error}</td>
                </tr>
              ) : (
                <tr key={s.id} className={`border-b border-neutral-200 ${s.id === "optimized" ? "bg-emerald-50 font-semibold" : ""}`}>
                  <td className="px-1.5 whitespace-nowrap">{s.label}</td>
                  <td className="px-1.5">{f(s.outputFps)}</td>
                  <td className="px-1.5">{f(s.inputFps)}</td>
                  <td className="px-1.5">{f(s.ticksPerSec, 0)}</td>
                  <td className="px-1.5">{f(s.cpuMsPerSec, 0)}</td>
                  <td className="px-1.5">{vsBaseline(s, base)}</td>
                  <td className="px-1.5">{f(s.mainMsPerSec, 0)}</td>
                  <td className="px-1.5">{f(s.workerBusyPct, 0)}</td>
                  <td className="px-1.5">{f(s.msPerResult)}</td>
                  <td className="px-1.5">{f(s.flmPerSec)}</td>
                  <td className="px-1.5">{f(s.gazePerSec)}</td>
                  <td className="px-1.5">{f(s.flmReusePct, 0)}</td>
                  <td className="px-1.5">{f(s.flmGuardPerSec)}</td>
                  <td className="px-1.5">{f(s.readbackMBps)}</td>
                  <td className="px-1.5">{f(s.warpMpixPerSec, 2)}</td>
                  <td className="px-1.5">{f(s.stageMean.faceLandmarker)}</td>
                  <td className="px-1.5">{f(s.stageMean.prepareInput)}</td>
                  <td className="px-1.5">{f(s.stageMean.blazeGaze)}</td>
                  <td className="px-1.5">{f(s.stageMean.gpuReadback)}</td>
                  <td className="px-1.5">{f(s.stageMean.total)}</td>
                  <td className="px-1.5">{f(s.totalP95)}</td>
                  <td className="px-1.5">{f(s.facePct, 0)}</td>
                  <td className="px-1.5">{f(s.fidelityMean, 2)}</td>
                  <td className="px-1.5">{f(s.fidelityP95, 2)}</td>
                  <td className="px-1.5">{f(s.targetErr, 1)}</td>
                  <td className="px-1.5">{f(s.targetErrP95, 1)}</td>
                  <td className="px-1.5">{f(s.lagMedian, 2)}</td>
                  <td className="px-1.5">{f(s.lagP90, 2)}</td>
                  <td className="px-1.5">{s.pressureMax}</td>
                  <td className="px-1.5">{f(s.longFrameMsPerSec, 0)}</td>
                  <td className="px-1.5">{s.tensorGrowth}</td>
                  <td className="px-1.5">{f(s.initSec)}</td>
                </tr>
              ),
            )}
          </tbody>
        </table>
      </div>

      {report.live.length > 0 && (
        <table className="mt-3 border-collapse">
          <thead>
            <tr className="border-b border-neutral-400 text-left">
              {["live test", "err px", "err %diag", "err cm", "fps", "points", "camera"].map((h) => (
                <th key={h} className="px-1.5 py-0.5 font-semibold">{h}</th>
              ))}
            </tr>
          </thead>
          <tbody>
            {report.live.map((l) => (
              <tr key={l.variantId} className="border-b border-neutral-200">
                <td className="px-1.5">{l.label}</td>
                <td className="px-1.5">{f(l.meanErrPx, 0)}</td>
                <td className="px-1.5">{f(l.meanErrPctDiag)}</td>
                <td className="px-1.5">{f(l.meanErrCm, 2)}</td>
                <td className="px-1.5">{f(l.outputFps)}</td>
                <td className="px-1.5">{l.points}/9</td>
                <td className="px-1.5">{l.camera}</td>
              </tr>
            ))}
          </tbody>
        </table>
      )}

      <p className="mt-3 text-neutral-500 max-w-3xl font-sans text-[11px]">
        CPU ms/s = main-thread capture + worker pipeline time per second (energy proxy; lower is better). FLM/s, CNN/s = model runs
        per second; RB MB/s = pixel data copied from the GPU to the CPU per second; warp Mpx/s = eye-patch pixels produced on the CPU.
        These four count work and do not depend on the device. Stage columns are mean ms per
        frame: FLM = MediaPipe face landmarks, prep = eye patch + head pose, gaze = BlazeGaze, gpuRd = GPU readback. Δgaze = mean distance
        to the baseline's displayed gaze over the clip, in % of the screen. err/err95 = displayed-gaze error to the target the person was
        looking at in the clip, after the same least-squares calibration for every variant, in % of the screen. press = highest CPU pressure state seen (Chromium). LoAF =
        main-thread long-frame ms/s. tens+ = TF.js tensors leaked during the window.
      </p>

      <div className="mt-3 flex gap-2 font-sans text-sm print:hidden">
        <button className="rounded border px-3 py-1" onClick={() => navigator.clipboard?.writeText(json)}>Copy JSON</button>
        <a
          className="rounded border px-3 py-1"
          href={URL.createObjectURL(new Blob([json], { type: "application/json" }))}
          download={`webeyetrack-bench-${report.runId}.json`}
        >
          Download JSON
        </a>
        <button className="rounded border px-3 py-1" onClick={onRestart}>New run</button>
      </div>
    </div>
  );
}
