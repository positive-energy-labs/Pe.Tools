#!/usr/bin/env bash
# Reproduce every Track 4 receipt into one directory. Linux checkout with `mise run setup` done.
#   labs/raze-20261219/fans-pod/tools/prove-all.sh <out-dir>
set -euo pipefail
POD="$(cd "$(dirname "$0")/.." && pwd)"
REPO="$(cd "$POD/../../.." && pwd)"
OUT="$(mkdir -p "${1:?out dir}" && cd "$1" && pwd)"
JITI="$REPO/ts/node_modules/.bin/jiti"
cd "$REPO"

echo "== typecheck + build engine"
"$REPO/ts/node_modules/.bin/tsc" -p "$POD/tsconfig.json"
node "$POD/tools/build.mjs" | tee "$OUT/build.json"
cp "$POD/provenance.json" "$OUT/provenance.json"

echo "== part 1: library-only repro, python geometry, engine re-measure"
"$JITI" "$POD/tools/repro-fc4.ts" > "$OUT/repro-fc4-library-only.json"
(cd "$POD" && node cli.mjs run --out "$OUT/result.json" && node cli.mjs run --summary --out "$OUT/summary.json")
for gap in 3 4 25 40; do (cd "$POD" && node cli.mjs run --summary --gap "$gap" --out "$OUT/summary-gap-$gap.json"); done

echo "== part 2a: CLI handoff"
(cd "$POD" && node cli.mjs handoff --out "$POD/handoff/native-handoff.json")
cp "$POD/handoff/native-handoff.json" "$OUT/native-handoff.json"

echo "== part 2b: Chromium"
node "$POD/tools/drive-chromium.mjs" "$OUT"

echo "== part 2c: agent door transcript"
mkdir -p "$OUT/agent"
i=0
for req in '{"action":"summary"}' \
           '{"action":"edit-proposal","set":{"move-return-run":{"deltaFt":[-0.1518,-0.1517,-0.2]}}}' \
           '{"action":"summary","select":"assume-joined","gap":3}' \
           '{"action":"handoff"}'; do
  i=$((i + 1))
  echo "$req" > "$OUT/agent/0$i-request.json"
  (cd "$POD" && echo "$req" | node cli.mjs tool > "$OUT/agent/0$i-reply.json")
done

echo "== part 2d: forked copy outside the repo"
FORK="$(mktemp -d)"
cp -r "$POD"/{cli.mjs,pod.json,provenance.json,AGENTS.md,README.md,engine,captures,criteria,proposals,pages,handoff,scripts} "$FORK/"
rm -rf "$FORK/engine/src"
(cd "$FORK" && node cli.mjs run --summary --out "$OUT/forked-copy-summary.json")
python3 - "$FORK" > "$FORK/criteria/firm.fork.json.new" <<'PY'
import json, sys
p = f"{sys.argv[1]}/criteria/firm.fork.json"; d = json.load(open(p))
d["forks"]["autoJoinGapIn"].update(value=3.5, by="a designer's own fork", why="tighter than the firm fork")
print(json.dumps(d, indent=2))
PY
mv "$FORK/criteria/firm.fork.json.new" "$FORK/criteria/firm.fork.json"
(cd "$FORK" && node cli.mjs run --summary --out "$OUT/forked-copy-3.5-summary.json")
rm -rf "$FORK"

echo "== part 3: hydronic probe"
node "$REPO/labs/raze-20261219/hydronic-compare/probe.mjs" > "$OUT/hydronic-probe.json"

echo "== part 4: space counterexample (needs dotnet/Pe.Space.Runner Release build)"
if [ ! -x "$REPO/dotnet/Pe.Space.Runner/bin/Release/net8.0/Pe.Space.Runner" ]; then
  USERPROFILE="$HOME" dotnet build "$REPO/dotnet/Pe.Space.Runner/Pe.Space.Runner.csproj" -c Release -v q -nologo
fi
"$JITI" "$REPO/labs/raze-20261219/cross-domain/space-probe.ts" "$OUT/space-probe.json" > /dev/null

echo "== cross-consumer hash table"
python3 - "$OUT" <<'PY'
import json, sys, os
o = sys.argv[1]; j = lambda p: json.load(open(os.path.join(o, p)))
cli = j("summary.json")["resultHash"]; fork = j("forked-copy-summary.json")["resultHash"]
chrom = {s["name"]: s["browserHash"] for s in j("chromium-receipt.json")["steps"]}
agent = [j(f"agent/0{i}-reply.json")["reply"].get("resultHash") for i in (1, 2, 3)]
rows = {
  "default (move-return-run, 4 in)": {"cli": cli, "forkedCopy": fork, "chromium": chrom["default-move-return-run"], "agent": agent[0]},
  "move with dz -0.2": {"chromium": chrom["move-edited-dz"], "agent": agent[1]},
  "assume-joined at 3 in": {"chromium": chrom["assume-joined-gap-3"], "agent": agent[2]},
}
for r in rows.values(): r["agree"] = len(set(r.values())) == 1
json.dump(rows, open(os.path.join(o, "consumers.json"), "w"), indent=2)
print(json.dumps(rows, indent=2))
assert all(r["agree"] for r in rows.values()), "consumers disagree"
PY
echo "ALL PROOFS WRITTEN TO $OUT"
