#!/usr/bin/env bash
# One reproducible proof of the converged raze-lab vertical (Linux; real disk, SQLite, processes, Chromium).
#   labs/raze-20261219/converged/prove-converged.sh <out-dir>
# Needs: Node 26 (node:sqlite, type stripping), `mise run setup` done (playwright-core + Chromium, jiti),
# strace, and dotnet for the C# compile and the optional Pe.Space.Runner sidecar
# (`USERPROFILE=$HOME dotnet build dotnet/Pe.Space.Runner -c Release`, `dotnet build dotnet/Pe.Revit.Scripting -p:EnableWindowsTargeting=true`).
set -euo pipefail
here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
out="$(mkdir -p "${1:?usage: prove-converged.sh <out-dir>}" && cd "$1" && pwd)"
echo "branch $(git -C "$here" rev-parse --abbrev-ref HEAD) @ $(git -C "$here" rev-parse HEAD)" | tee "$out/run-console.txt"
node "$here/proof/prove.ts" "$out" 2>&1 | tee -a "$out/run-console.txt"
exit "${PIPESTATUS[0]}"
