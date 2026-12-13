#!/usr/bin/env python3
"""Energy per benchmark window from a Firefox Profiler power profile.

Firefox's profiler (feature "power") records energy per process from the
hardware's energy counters, with no extra tools or admin rights. This script
sums that energy over every measurement window of a benchmark report (each
variant, and the idle window with the clip playing but no tracker), subtracts
idle power, and checks how well the browser-only metrics track it.

    python3 bench/firefox_energy.py profile.json report.json [energy-out.json]

Capture: start Firefox with
    MOZ_PROFILER_STARTUP=1 MOZ_PROFILER_STARTUP_FEATURES=power,cpu
    MOZ_PROFILER_SHUTDOWN=/path/profile.json
run the benchmark page, then quit Firefox normally (the profile is written on
shutdown). bench/run_firefox_energy.mjs automates this.
"""
import json
import sys
from datetime import datetime

PWH_TO_J = 1e-12 * 3600  # Firefox power counters are in picowatt-hours


def power_samples(profile):
    """(absolute ms since epoch, joules) for every power-counter sample of every process."""
    out = []

    def walk(p):
        t0 = p["meta"]["startTime"]
        for c in p.get("counters", []):
            if c.get("category") != "power":
                continue
            s = c["samples"]
            ti, ci = s["schema"]["time"], s["schema"]["count"]
            for row in s["data"]:
                out.append((t0 + row[ti], row[ci] * PWH_TO_J))
        for child in p.get("processes", []):
            walk(child)

    walk(profile)
    return out


def ms(iso):
    return datetime.fromisoformat(iso.replace("Z", "+00:00")).timestamp() * 1000


def window_watts(samples, start_iso, end_iso):
    a, b = ms(start_iso), ms(end_iso)
    joules = sum(j for t, j in samples if a < t <= b)
    return joules / ((b - a) / 1000)


def pearson(xs, ys):
    n = len(xs)
    mx, my = sum(xs) / n, sum(ys) / n
    sxy = sum((x - mx) * (y - my) for x, y in zip(xs, ys))
    sxx = sum((x - mx) ** 2 for x in xs)
    syy = sum((y - my) ** 2 for y in ys)
    return sxy / (sxx * syy) ** 0.5 if sxx and syy else float("nan")


def main():
    if len(sys.argv) not in (3, 4):
        sys.exit(__doc__)
    samples = power_samples(json.load(open(sys.argv[1])))
    report = json.load(open(sys.argv[2]))
    if isinstance(report, list):  # localStorage dump: newest run first
        report = report[0]

    # Idle power: mean of the idle windows before the first and after the last variant
    idles = [window_watts(samples, report[k]["wallStart"], report[k]["wallEnd"])
             for k in ("idle", "idleEnd") if report.get(k)]
    idle_w = sum(idles) / len(idles) if idles else 0.0
    print(f"run {report['runId']} · {report['device'].get('browser')} · idle (clip only) {idle_w:.2f} W"
          f" (windows: {', '.join(f'{w:.3f}' for w in idles)} W)")
    if len(idles) == 2 and abs(idles[0] - idles[1]) > 0.05:
        print(f"WARNING: idle windows differ by {abs(idles[0] - idles[1]):.3f} W")
    print(f"{'variant':<12} {'W':>6} {'net W':>6} {'vs base':>8} {'gaze/s':>7} {'mJ/gaze':>8} {'CPU ms/s':>9}")

    rows, base, out = [], None, {"runId": report["runId"], "seed": report.get("seed"), "idleW": idle_w, "idleWindowsW": idles, "variants": {}}
    for s in report["replay"]:
        if s["id"] == "baseline" and s.get("wallStart") and not s.get("error"):
            base = window_watts(samples, s["wallStart"], s["wallEnd"]) - idle_w
    for s in report["replay"]:
        if s.get("error") or not s.get("wallStart"):
            continue
        w = window_watts(samples, s["wallStart"], s["wallEnd"])
        net = w - idle_w
        vs = f"{(net - base) / base * 100:+.0f}%" if base and s["id"] != "baseline" else ""
        fps = s.get("outputFps") or 0
        mj = net / fps * 1000 if fps else float("nan")
        rows.append((s, net))
        out["variants"][s["id"]] = {"label": s["label"], "W": w, "netW": net, "mJPerGaze": mj}
        print(f"{s['label']:<12} {w:>6.2f} {net:>6.2f} {vs:>8} {fps:>7.1f} {mj:>8.1f} {s['cpuMsPerSec']:>9.0f}")

    if len(rows) >= 3:
        print("\nHow well each browser-only metric tracks net energy across variants (Pearson r):")
        nets = [n for _, n in rows]
        for k in ["cpuMsPerSec", "workerBusyPct", "mainMsPerSec", "outputFps",
                  "flmPerSec", "gazePerSec", "readbackMBps", "warpMpixPerSec"]:
            xs = [r.get(k) for r, _ in rows]
            if all(isinstance(x, (int, float)) for x in xs):
                print(f"  {k:<16} r = {pearson(xs, nets):+.2f}")


    if len(sys.argv) == 4:
        json.dump(out, open(sys.argv[3], "w"), indent=1)


if __name__ == "__main__":
    main()
