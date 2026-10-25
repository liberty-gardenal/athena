#!/usr/bin/env bash
# Samples CPU and memory of a running Athena and the WebKit processes it owns, so a performance
# change is measured instead of guessed.
#
# Usage: scripts/perf-sample.sh [installed|dev] [samples=10] [interval_s=2]
#   installed  /Applications/Athena.app (default)
#   dev        target/debug/athena from `npm run app`
set -euo pipefail

TARGET="${1:-installed}"
SAMPLES="${2:-10}"
INTERVAL="${3:-2}"

case "$TARGET" in
  installed) PATTERN="/Applications/Athena.app/Contents/MacOS/athena" ;;
  dev) PATTERN="target/debug/athena$" ;;
  *) echo "unknown target: $TARGET (installed|dev)" >&2; exit 2 ;;
esac

MAIN="$(pgrep -f "$PATTERN" | head -1 || true)"
if [ -z "$MAIN" ]; then
  echo "Athena ($TARGET) is not running" >&2
  exit 1
fi

# WKWebView helpers are not children of the app; they are spawned right after it, so they are the
# WebKit processes whose pid is the closest above the app's.
webkit_pid() {
  ps -axo pid=,command= | awk -v main="$MAIN" -v kind="$1" '
    $0 ~ "com.apple.WebKit." kind && $1 > main { if (!best || $1 < best) best = $1 }
    END { print best }'
}
WEB="$(webkit_pid WebContent)"
GPU="$(webkit_pid GPU)"

echo "athena=$MAIN webcontent=${WEB:-?} gpu=${GPU:-?}  ($SAMPLES samples every ${INTERVAL}s)"
printf '%-8s %8s %8s %8s %8s %8s %8s\n' sample core% coreMB web% webMB gpu% gpuMB
sum_core=0; sum_web=0; sum_gpu=0
for i in $(seq 1 "$SAMPLES"); do
  read -r core_cpu core_rss < <(ps -o %cpu=,rss= -p "$MAIN" 2>/dev/null || echo "0 0")
  read -r web_cpu web_rss < <(ps -o %cpu=,rss= -p "${WEB:-0}" 2>/dev/null || echo "0 0")
  read -r gpu_cpu gpu_rss < <(ps -o %cpu=,rss= -p "${GPU:-0}" 2>/dev/null || echo "0 0")
  printf '%-8s %8s %8d %8s %8d %8s %8d\n' "$i" "$core_cpu" $((core_rss / 1024)) "$web_cpu" $((web_rss / 1024)) "$gpu_cpu" $((gpu_rss / 1024))
  sum_core=$(echo "$sum_core + $core_cpu" | bc)
  sum_web=$(echo "$sum_web + $web_cpu" | bc)
  sum_gpu=$(echo "$sum_gpu + $gpu_cpu" | bc)
  [ "$i" -lt "$SAMPLES" ] && sleep "$INTERVAL"
done
printf 'average  core %.1f%%  web %.1f%%  gpu %.1f%%\n' \
  "$(echo "$sum_core / $SAMPLES" | bc -l)" "$(echo "$sum_web / $SAMPLES" | bc -l)" "$(echo "$sum_gpu / $SAMPLES" | bc -l)"
