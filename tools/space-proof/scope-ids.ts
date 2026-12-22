import { readFileSync } from "node:fs";
import { scopeOf } from "../../ts/products/ducts/domain/src/system-scope.ts";
import { neighboursOf } from "../../ts/products/ducts/domain/src/neighbours.ts";

const raw = readFileSync(process.argv[2]!, "utf8");
const saved = JSON.parse(raw.slice(raw.indexOf("{")));
const snapshot = saved.response ?? saved;
const members: Record<string, number[] | null> = {};
const page: Record<string, number[] | null> = {};
const sorted = (ids: Iterable<number>) => [...new Set(ids)].filter((id) => id > 0).sort((a, b) => a - b);
for (const system of process.argv.slice(3)) {
  const scope = scopeOf(snapshot, [system]);
  if (!scope?.members.size) {
    members[system] = page[system] = null;
    continue;
  }
  const stubs = neighboursOf(snapshot, scope.members, { stubFt: 10, hop: "same-classification" })
    .flatMap((n) => n.stub)
    .filter((id) => !scope.members.has(id));
  members[system] = sorted(scope.members);
  page[system] = sorted([...scope.members, ...stubs]);
}
console.log(JSON.stringify({ members, page }));
