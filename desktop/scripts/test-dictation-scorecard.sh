#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")"
log=$(mktemp)
trap 'rm -f "$log"' EXIT
cat > "$log" <<'DATA'
2026-01-01T00:00:00Z INFO eavesy started version="0.25" build="abc"
2026-01-01T00:00:01Z INFO dictation observed in field stop_to_visible_ms=1 short_clean=true
2026-01-01T00:00:02Z INFO dictation delivered delivery="pasted_unverified" delivery_ms=15
2026-01-01T00:00:03Z INFO dictation delivery finished stop_to_delivery_ms=350 short_clean=true
2026-01-01T00:00:04Z INFO dictation observed in field stop_to_visible_ms=499 short_clean=true
2026-01-01T00:00:05Z INFO dictation observed in field stop_to_visible_ms=500 short_clean=true
2026-01-01T00:00:06Z INFO dictation observed in field stop_to_visible_ms=200 short_clean=false
2026-01-01T00:00:07Z INFO dictation observed in field stop_to_visible_ms=250 short_clean=false
2026-01-01T00:00:08Z INFO dictation observed in field stop_to_visible_ms=900
2026-01-01T00:00:09Z INFO dictation observed in field stop_to_visible_ms=oops short_clean=true
2026-01-01T00:00:10Z INFO dictation delivered delivery="draft_kept"
2026-01-01T00:00:11Z INFO dictation delivery finished stop_to_delivery_ms=351 short_clean=false
2026-01-01T00:00:12Z INFO dictation delivery finished stop_to_delivery_ms=349
DATA
report=$(bash dictation-scorecard.sh --since 2026-01-01T00:00:02 "$log")
for expected in '0.25 abc' 'Delivery worker only (1)' 'median 15 ms' 'median 350 ms' 'median 499.5 ms' \
  'Stop to first field observation (5)' 'short Clean delivery finishes: 1, field observations: 2' \
  'under 500 ms (observed only): 1 of 2 observations (50%)'; do
  grep -Fq "$expected" <<< "$report" || { echo "Missing $expected in $report"; exit 1; }
done
empty=$(bash dictation-scorecard.sh --since 2026-01-01T00:00:08 "$log")
grep -Fq 'under 500 ms (observed only): unavailable' <<< "$empty"
