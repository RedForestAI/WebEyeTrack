#!/bin/sh
# Repeats the Firefox energy benchmark N times with a different variant order
# (seed) each time, keeping only the small report and energy files.
#
#   bench/run_repeats.sh <benchmark-url> <out-dir> <quick|rates|full> <N> [first-seed]
set -e
url=$1; out=$2; mode=$3; n=$4; first=${5:-1}
here=$(cd "$(dirname "$0")" && pwd)
mkdir -p "$out"
i=$first
while [ "$i" -lt $((first + n)) ]; do
  p="$out/seed$i"
  sep='?'; case "$url" in *\?*) sep='&';; esac
  node "${RUNNER:-$here/run_firefox_energy.mjs}" "$url${sep}seed=$i" "$p" "$mode" > "$p.log" 2>&1
  python3 "$here/firefox_energy.py" "$p.profile.json" "$p.report.json" "$p.energy.json" > "$p.energy.txt"
  rm -f "$p.profile.json"
  echo "seed $i done $(date +%H:%M)"
  i=$((i + 1))
  sleep 60   # let the machine cool between repetitions
done
