// Focus ids per /duct-systems system, from a saved `ducts.snapshot` call. `members` is what the gate pins:
// the raw snapshot's `scopeOf` members. `page` is what the /duct-systems model picture sends before pricing
// (products/ducts/web/src/duct-systems/screen/screen.tsx:1007 useNeighbours -> sibling picture.tsx:214
// stubIdsOf + ductsFocus -> apps/web/src/scene/picture/picture.tsx:134 captureRequest):
// those members plus the connector stubs of `neighboursOf` at the selection.ts:18 DUCTS_MULTI defaults (stubFt 10,
// same-classification hop). Priced (`drawn`) members join only after pricing and are not modelled here.
// usage (from ts/apps/pea): vp exec jiti <this file> <snapshot.out> <system> [<system>...]
//   -> JSON on stdout: { members: {system: ids|null}, page: {system: ids|null} }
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
