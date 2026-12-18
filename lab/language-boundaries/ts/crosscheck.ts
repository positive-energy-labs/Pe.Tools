/**
 * Boundary 1 applied to the PRODUCTION calc: the real ducts-domain buildCalc (walk.ts + build.ts) re-run at 3 and 4 in
 * by re-deriving C#'s pre-classified `autoJoin` booleans in TS from the capture's raw gap and facing. Today the shipped
 * calc cannot do this offline: walk.ts trusts `near.ports[].autoJoin`, which C# DuctHealth baked at capture time under
 * the selector's AutoJoinGapIn, so a criterion change needs a fresh Revit read. Run with jiti (build.ts uses TS
 * parameter properties, which Node strip-only mode refuses):
 *   node --import ../../../ts/node_modules/jiti/lib/jiti-register.mjs crosscheck.ts
 */
import { readFileSync } from "node:fs";
import { FIXTURE } from "./paths.ts";
import { RULES, withGap } from "./rules.ts";
import { classify, elementsOf, rawNearOf, run } from "./kernel.ts";

const D = "../../../ts/products/ducts/domain/src";
const { nativeResponseSchema } = await import("../../../ts/packages/host-contracts/src/decoders.ts");
const { inputsFor } = await import(`${D}/test-inputs.ts`);
const { suggestRoster } = await import(`${D}/roster.ts`);
const { buildCalc } = await import(`${D}/fans/calc/build.ts`);

const raw = JSON.parse(readFileSync(FIXTURE, "utf8"));
const fan = { unitId: 6034271, portIndex: 1 };

/** The capture re-classified under `gap` in TS: autoJoin recomputed from raw physics, tolerances restated. */
function reclassified(gap: number) {
  const s = structuredClone(raw);
  const byId = elementsOf(s);
  const near = rawNearOf(s.issues);
  for (const i of s.issues) {
    if (i.kind !== "open-end" || !i.near) continue;
    const mate = classify(near.get(`${i.elementId}:${i.connector}`), byId, withGap(gap));
    // Only partners the read holds can be classified from raw facts; the rest keep C#'s verdict (all false here).
    for (const p of i.near.ports) p.autoJoin = !!mate && p.elementId === mate.elementId && p.connector === mate.connector;
  }
  s.tolerances = { ...s.tolerances, autoJoinGapIn: gap };
  return s;
}

function real(snapshotJson: any, cfm: number | null) {
  const snapshot = nativeResponseSchema("ducts.snapshot.walk").parse(snapshotJson);
  const { fans, suggestions } = suggestRoster(snapshot);
  const t0 = performance.now();
  const calc = buildCalc({ snapshot, grids: {}, roster: [...fans, ...suggestions], fan,
    inputs: inputsFor(snapshot, { slot: "revit:Flow", ...(cfm != null ? { endCfm: { 6034271: cfm } } : {}) }) });
  const ms = performance.now() - t0;
  const ret = calc.paths.find((p: any) => p.side === "return");
  return {
    ms,
    claim: calc.claim.kind,
    blockingIds: calc.claim.kind === "incomplete" ? calc.claim.blockingIds : [],
    flowCfm: calc.fan.flowCfm,
    returnPath: ret && { end: ret.end, legIds: ret.legIds, knownInWg: ret.knownInWg, blockerIds: ret.blockerIds },
    returnTotals: calc.totals.return,
    notes: (calc.notes ?? []).map((n: any) => n.text ?? n),
    legs: Object.fromEntries(Object.entries(calc.legs).map(([k, l]: any) => [k, { kind: l.kind, lossInWg: l.lossInWg, lossSource: l.lossSource?.kind, ref: l.lossSource?.ref }])),
    assumedLegs: Object.keys(calc.assumed?.legs ?? {}),
    blockers: calc.blockers.map((b: any) => ({ id: b.id, detail: b.detail })),
  };
}

const out: any = { fixture: FIXTURE, fan, shippedCapture: real(raw, null), thresholds: {} };
for (const gap of [3, 4]) {
  const s = reclassified(gap);
  const kernel = run(elementsOf(s), rawNearOf(s.issues), fan.unitId, fan.portIndex, withGap(gap, RULES)).sides.find((x) => x.name === "return")!;
  out.thresholds[gap] = {
    real: { noFlow: real(s, null), cfm500: real(s, 500), cfm700: real(s, 700) },
    kernel: { end: kernel.end, autoJoins: kernel.autoJoins, blockers: kernel.blockers, bounds: kernel.bounds, legs: kernel.legs.map((l) => l.id) },
  };
}
console.log(JSON.stringify(out, null, 1));
