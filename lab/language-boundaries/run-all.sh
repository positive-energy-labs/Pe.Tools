#!/usr/bin/env bash
# Every measurement, sequentially (never concurrently: they share CPUs). Output: $LAB_OUT (default: the raze-lab run dir).
set -euo pipefail
LAB="$(cd "$(dirname "$0")" && pwd)"
"$LAB/setup.sh"
cd "$LAB/ts"
JITI="$LAB/../../ts/node_modules/jiti/lib/jiti-register.mjs"
OUT="$(node -e 'import("./paths.ts").then(m=>console.log(m.OUT))')"
mkdir -p "$OUT"
node --import "$JITI" crosscheck.ts > "$OUT/crosscheck-real-buildcalc.json" 2>/dev/null
node bench.ts
node browser.ts > /dev/null
node editcycle.ts
node feasibility.ts > /dev/null
node summarize.ts
