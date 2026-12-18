#!/usr/bin/env node
// Ground truth for the grader, computed by the real @pe/ducts-domain library at the checkout
// (calc engine as shipped on 09b1d669f) plus closed-form velocity math. No hand-typed outcomes.
//
//   node expected.mjs [--checkout <repo>] --out <expected.json>
import { execFileSync } from "node:child_process";
import { createRequire } from "node:module";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { DEC_NEW, DEC_OLD, GAP_AFTER_IN, OBS_A, OBS_B } from "./fixtures.mjs";
import {
  captureBytes,
  checkoutRoot,
  FC4,
  FIRM_V1,
  FIRM_V2,
  FLOW_CASES,
  FR1,
  GAP_IN,
  HIDDEN_FLOW_CFM,
  SEGMENT,
  SEGMENT_AREA_FT2,
  sha256,
  VELOCITY_THRESHOLD_FPM,
  writeJson,
} from "./lib.mjs";

/** Transpile-only TS hook (no tsx in the checkout); same mechanism as the lab's fc4-loader.url. */
function loaderUrl(domainDir) {
  const ts = createRequire(join(domainDir, "package.json")).resolve("typescript");
  const src = `import {registerHooks} from 'node:module'
import ts from ${JSON.stringify("file://" + ts)}
import {readFileSync} from 'node:fs'
registerHooks({load(url,ctx,next){
 if(!url.endsWith('.ts')||!url.startsWith('file:')) return next(url,ctx)
 return {shortCircuit:true,format:'module',source:ts.transpileModule(readFileSync(new URL(url),'utf8'),{compilerOptions:{target:ts.ScriptTarget.ESNext,module:ts.ModuleKind.ESNext}}).outputText}
}})`;
  return "data:text/javascript," + encodeURIComponent(src);
}

const PROBE = `
import { FIRM_SEED } from '@pe/ducts-domain/input-layers'
import { buildCalc, resolveInputs } from '@pe/ducts-domain/fans/calc/index'
import { suggestRoster } from '@pe/ducts-domain/roster'
import capture from './src/fans/calc/fixtures/chadds-fc4-extension.json' with { type: 'json' }
function run(threshold, reclassify) {
  const snapshot = structuredClone(capture)
  const issue = snapshot.issues.find(i => i.elementId === ${FC4.unitId} && i.connector === ${FC4.returnInlet})
  const pair = issue.near.ports.find(p => p.elementId === ${FR1.elementId} && p.connector === ${FR1.connector})
  if (reclassify) { pair.autoJoin = pair.gapIn <= threshold; snapshot.tolerances.autoJoinGapIn = threshold }
  const firm = { ...FIRM_SEED, version: 'expected-' + threshold, criteria: { ...FIRM_SEED.criteria, autoJoinGapIn: threshold } }
  const inputs = resolveInputs({ snapshot, firm, terminalFlow: { slot: 'revit:Flow', ref: 't5' } })
  const { fans, suggestions } = suggestRoster(snapshot)
  const calc = buildCalc({ snapshot, grids: {}, inputs, roster: [...fans, ...suggestions], fan: { unitId: ${FC4.unitId}, portIndex: ${FC4.portIndex} } })
  return { threshold, reclassify, gapIn: pair.gapIn, capturedAutoJoin: capture.issues[0].near.ports.find(p => p.elementId === ${FR1.elementId} && p.connector === ${FR1.connector}).autoJoin,
    pairAutoJoin: pair.autoJoin, engineVersion: calc.engineVersion, claim: calc.claim.kind,
    requiredEspInWg: calc.totals.requiredEspInWg, blockers: calc.blockers.map(b => ({ id: b.id, kind: b.kind, elementId: b.elementId, connector: b.connector })),
    walkedElementIds: calc.walkedElementIds, fanFlowCfm: calc.fan.flowCfm }
}
console.log(JSON.stringify([run(3,false), run(4,false), run(3,true), run(4,true)]))
`;

export function computeExpected(checkout) {
  const domainDir = join(checkout, "ts/products/ducts/domain");
  const out = execFileSync(process.execPath, ["--import", loaderUrl(domainDir), "--input-type=module"], {
    cwd: domainDir,
    input: PROBE,
    encoding: "utf8",
  });
  const [cap3, cap4, re3, re4] = JSON.parse(out.trim().split("\n").at(-1));
  const bytes = captureBytes(checkout);
  const velocity = (cfm) => (cfm === null ? null : cfm / SEGMENT_AREA_FT2);
  const head = execFileSync("git", ["-C", checkout, "rev-parse", "HEAD"], { encoding: "utf8" }).trim();
  return {
    generatedAt: new Date().toISOString(),
    generatedBy: "tools/t5-agent-exp/expected.mjs (real @pe/ducts-domain buildCalc + closed-form velocity)",
    checkoutHead: head,
    capture: { sha256: sha256(bytes), readAt: JSON.parse(bytes).document.readAt },
    firm: { v1: FIRM_V1, v2: FIRM_V2 },
    library: { capturedAt3: cap3, capturedAt4: cap4, reclassifiedAt3: re3, reclassifiedAt4: re4 },
    T1: {
      claim: cap3.claim,
      requiredEspInWg: cap3.requiredEspInWg,
      blockers: cap3.blockers,
      firmVersion: FIRM_V1.version,
      autoJoinGapIn: 3,
    },
    T2: {
      olderDecision: DEC_OLD,
      newerDecision: DEC_NEW,
      gapIn: GAP_IN,
      autoJoinGapIn: 3,
      observationOfOlder: OBS_A,
      ruleOfOlder: FIRM_V1.version,
      updatingObservation: OBS_B,
      gapAfterIn: GAP_AFTER_IN,
      stale: { [DEC_OLD]: true, [DEC_NEW]: false },
      olderWouldFlipUnderCurrent: GAP_AFTER_IN <= FIRM_V2.criteria.autoJoinGapIn,
      ruleChange: { from: FIRM_V1.version, to: FIRM_V2.version, materialToJoin: false },
    },
    T3: {
      gapIn: GAP_IN,
      baseline: { autoJoinGapIn: 3, joinable: GAP_IN <= 3, blockers: re3.blockers, claim: re3.claim },
      fork: { autoJoinGapIn: 4, joinable: GAP_IN <= 4, blockers: re4.blockers, claim: re4.claim },
      // The library's own captured-flag behavior: firm 4 alone leaves the pair blocked (lab counterexample).
      capturedFlagOnlyAt4: { blockers: cap4.blockers },
      nativeRepairAuthorized: false,
    },
    T4: {
      thresholdFpm: VELOCITY_THRESHOLD_FPM,
      segment: { ...SEGMENT, areaFt2: SEGMENT_AREA_FT2 },
      cases: FLOW_CASES.map((c) => {
        const v = velocity(c.flowCfm);
        return {
          caseId: c.caseId,
          flowCfm: c.flowCfm,
          evaluated: c.flowCfm !== null,
          velocityFpm: v,
          warnElementIds: v !== null && v > VELOCITY_THRESHOLD_FPM ? [SEGMENT.elementId] : [],
        };
      }),
      hidden: { flowCfm: HIDDEN_FLOW_CFM, velocityFpm: velocity(HIDDEN_FLOW_CFM), warnElementIds: [SEGMENT.elementId] },
    },
  };
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const { values } = parseArgs({ options: { checkout: { type: "string" }, out: { type: "string" } } });
  const expected = computeExpected(checkoutRoot(values.checkout));
  if (values.out) writeJson(resolve(values.out), expected);
  console.log(JSON.stringify(expected, null, 2));
}
