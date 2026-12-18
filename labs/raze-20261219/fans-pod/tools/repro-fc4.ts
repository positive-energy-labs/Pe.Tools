// Independent FC-4 repro: first-party library only (no Pod engine code), on the repo fixture itself.
//   ts/node_modules/.bin/jiti labs/raze-20261219/fans-pod/tools/repro-fc4.ts
// Prints: what resolveInputs resolves for autoJoinGapIn under a firm of 3 and of 4, and what the walk
// actually measured the FC-4 return inlet under (blocker detail + snapshot.tolerances), unmodified.
import { nativeResponseSchema } from "../../../../ts/packages/host-contracts/src/decoders.ts";
import { suggestRoster } from "../../../../ts/products/ducts/domain/src/roster.ts";
import { resolveInputs } from "../../../../ts/products/ducts/domain/src/calc/inputs.ts";
import { buildCalc } from "../../../../ts/products/ducts/domain/src/fans/calc/build.ts";
import { DUCTS_DEFAULT_CRITERIA } from "../../../../ts/products/ducts/contract/src/duct-inputs.ts";
import fc4 from "../../../../ts/products/ducts/domain/src/fans/calc/fixtures/chadds-fc4-extension.json" with { type: "json" };

const snapshot = nativeResponseSchema("ducts.snapshot.walk").parse(fc4);
const { fans, suggestions } = suggestRoster(snapshot);
const out = [3, 4].map((gap) => {
  const inputs = resolveInputs({
    snapshot,
    work: {},
    firm: { version: `firm-${gap}`, criteria: { ...DUCTS_DEFAULT_CRITERIA, autoJoinGapIn: gap } },
    terminalFlow: { slot: "revit:Flow", ref: "repro" },
  });
  const calc = buildCalc({ snapshot, grids: {}, inputs, roster: [...fans, ...suggestions], fan: { unitId: 6034271, portIndex: 1 } });
  const b = calc.blockers.find((x) => x.elementId === 6034271 && x.connector === 3);
  return {
    firmAutoJoinGapIn: gap,
    resolved: { value: inputs.criteria.autoJoinGapIn.value, source: inputs.criteria.autoJoinGapIn.source, ref: inputs.criteria.autoJoinGapIn.ref },
    snapshotToleranceTheWalkReads: snapshot.tolerances?.autoJoinGapIn,
    capturedNearPort: snapshot.issues.find((i) => i.id === "open-end:6034271:3")?.near?.ports.find((p) => p.elementId === 6404729 && p.connector === 4),
    fc4ReturnInletBlocker: b ? { id: b.id, detail: b.detail } : null,
    claim: calc.claim.kind,
    requiredEspInWg: calc.totals.requiredEspInWg,
  };
});
console.log(JSON.stringify({ roster: [...fans, ...suggestions], runs: out }, null, 2));
