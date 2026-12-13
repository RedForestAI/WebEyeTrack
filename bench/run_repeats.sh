#!/bin/sh
# Repeats the Firefox energy benchmark N times with a different variant order
# (seed) each time, keeping only the small report and energy files.
#
#   bench/run_repeats.sh <benchmark-url> <out-dir> <mode> <N> [first-seed]
#
# <mode> is a benchmark plan (quick, rates, ablation, full) or several joined by
# "+", e.g. "ablation+rates": each runs as its own browser session per seed.
# Firefox may fail to write the power profile for sessions over ~12 minutes,
# so prefer "ablation+rates" to "full".
set -e
url=$1; out=$2; mode=$3; n=$4; first=${5:-1}
here=$(cd "$(dirname "$0")" && pwd)
mkdir -p "$out"
i=$first
while [ "$i" -lt $((first + n)) ]; do
  for m in $(echo "$mode" | tr '+' ' '); do
    p="$out/$m-seed$i"
    sep='?'; case "$url" in *\?*) sep='&';; esac
    if node "${RUNNER:-$here/run_firefox_energy.mjs}" "$url${sep}seed=$i" "$p" "$m" > "$p.log" 2>&1; then
      python3 "$here/firefox_energy.py" "$p.profile.json" "$p.report.json" "$p.energy.json" > "$p.energy.txt" || echo "seed $i $m: energy failed"
    else
      echo "seed $i $m: run failed"
    fi
    [ -f "$p.profile.json" ] && gzip -f "$p.profile.json"   # keep the raw power trace
    echo "seed $i $m done $(date +%H:%M)"
    sleep 30
  done
  i=$((i + 1))
  sleep 60   # let the machine cool between repetitions
done
