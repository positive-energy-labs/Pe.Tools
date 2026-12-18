// One function every surface calls: CLI, agent door and the browser's API all return evaluateLine()'s bytes.
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { run, ENGINE } from "../../fans-pod/engine/engine.mjs";
import { canonical, hashOf, sha256Hex } from "./canonical.ts";
import { rehydrate, type Capture, type Sighting } from "./capture.ts";
import { decidePair } from "./decide.ts";
import type { Commit, Project, Ref } from "./store.ts";

const enginePath = fileURLToPath(new URL("../../fans-pod/engine/engine.mjs", import.meta.url));
export const TOOL = { id: ENGINE.id as string, version: ENGINE.version as string, bundleSha256: sha256Hex(readFileSync(enginePath)) };

export interface Work {
  schema: "pe.converged.work/1";
  capture: Ref; // capture-content
  sighting: Ref; // the read whose session facts the engine sees
  criteria: Ref;
  proposal: Ref;
  note?: string;
}
interface CriteriaFork { upstream: { criteria: { autoJoinGapIn: number } }; forks: { autoJoinGapIn?: { value: number; upstreamValue: number; by: string; why: string } } }
interface Proposal { selected: string; end: { elementId: number; connector: number }; partner: { elementId: number; connector: number } }

/** Run the Fans engine on a Work's inputs. Pure over the store's bytes. */
export function runWork(p: Project, work: Work) {
  const content = p.get<{ capture: Capture }>(work.capture);
  const sighting = p.get<Sighting>(work.sighting);
  if (sighting.content !== work.capture) throw new Error(`sighting ${work.sighting} is of other content`);
  const criteria = p.get<CriteriaFork>(work.criteria);
  const proposal = p.get<Proposal>(work.proposal);
  const capture = rehydrate(content, sighting);
  return { r: run({ capture, criteria, proposal } as never) as EngineResult, content, criteria, proposal };
}

export function derivationOf(p: Project, workRef: Ref) {
  const work = p.get<Work>(workRef);
  const { r } = runWork(p, work);
  return { schema: "pe.converged.derivation/1", tool: TOOL, inputs: { capture: work.capture, sighting: work.sighting, criteria: work.criteria, proposal: work.proposal }, engineInputs: r.inputs, resultHash: r.resultHash };
}

/** The view of one line's head, identical bytes on every surface. */
export function evaluateLine(p: Project, lineName: string) {
  const line = p.line(lineName);
  const commit = p.get<Commit>(line.head);
  const work = p.get<Work>(commit.work);
  const { r, content, criteria, proposal } = runWork(p, work);
  const gap = criteria.forks.autoJoinGapIn?.value ?? criteria.upstream.criteria.autoJoinGapIn;
  const derivation = commit.adds.map((a) => ({ a, k: p.kindOf(a) })).find((x) => x.k === "derivation");
  const stored = derivation ? p.get<{ resultHash: string; tool: typeof TOOL }>(derivation.a) : null;
  const q2 = r.question2_design;
  const calcLine = (c: EngineCalc | null) =>
    c && {
      walkMeasuredUnderIn: c.walkMeasuredUnderIn,
      endBlocker: c.endBlocker?.detail ?? null,
      autoJoins: c.autoJoins,
      pressure: { status: c.pressure.status, knownInWg: c.pressure.knownInWg, totalStaticInWg: c.pressure.totalStaticInWg, withheldBecause: c.pressure.withheldBecause },
    };
  const selected = calcLine(q2.proposal.calcs.fork);
  const adoptedFrom = commit.act === "adopt" ? p.history(lineName)[0]!.commit.parents.slice(1).map((ref) => ({ ref, message: p.get<Commit>(ref).message })) : [];
  const view = {
    schema: "pe.converged.line-view/1",
    project: { id: p.id, name: p.name },
    line: { name: line.name, visibility: line.visibility, head: line.head },
    commit: { author: commit.author, actor: commit.actor, onBehalfOf: commit.onBehalfOf ?? null, at: commit.at, act: commit.act, message: commit.message, parents: commit.parents },
    adoptedFrom,
    history: p.history(lineName).map(({ ref, commit: c }) => ({ ref, act: c.act, author: c.author, actor: c.actor, onBehalfOf: c.onBehalfOf ?? null, message: c.message })),
    criterion: {
      autoJoinGapIn: gap,
      source: criteria.forks.autoJoinGapIn ? "fork" : "firm upstream",
      fork: criteria.forks.autoJoinGapIn ?? null,
    },
    measured: { capturedGapIn: r.question1_measured.capturedGapIn, axialIn: r.question1_measured.axialIn, lateralIn: r.question1_measured.lateralIn, reading: r.question1_measured.reading, captureCanAnswer: r.question1_measured.fidelity.captureCanAnswerFork },
    decision: decidePair(content, proposal.end, proposal.partner, gap),
    capturedPairUnderCriterion: calcLine(q2.calcs.forkRemeasured),
    proposal: { selected: q2.proposal.selected, pairAfter: q2.proposal.pairAfter, criterionIndependent: q2.proposal.criterionIndependent, calc: selected },
    fanPressure: {
      status: selected?.pressure.status ?? "unanswerable",
      requiredEspInWg: selected?.pressure.totalStaticInWg ?? null,
      knownFloorInWg: selected?.pressure.knownInWg ?? null,
      withheldBecause: selected?.pressure.withheldBecause ?? ["the capture cannot answer this criterion"],
    },
    native: { asCaptured: r.question3_native.asCaptured.predicted, asProposed: r.question3_native.asProposed.predicted },
    handoff: { executable: r.handoff.executable, personOnly: r.handoff.personOnly, withheld: r.handoff.withheld.map((w) => w.parameter) },
    engine: { tool: TOOL, inputs: r.inputs, resultHash: r.resultHash, storedDerivation: stored?.resultHash ?? null, fresh: stored ? stored.resultHash === r.resultHash && stored.tool.bundleSha256 === TOOL.bundleSha256 : false },
  };
  return { ...view, viewHash: hashOf(view) };
}

export function compareLines(p: Project, a: string, b: string) {
  const A = evaluateLine(p, a);
  const B = evaluateLine(p, b);
  const pick = (v: ReturnType<typeof evaluateLine>) => ({
    criterionIn: v.criterion.autoJoinGapIn,
    pairJoinsInCalc: v.decision.joinsInCalc,
    warnings: v.decision.warnings.map((w) => w.kind),
    endBlocker: v.capturedPairUnderCriterion?.endBlocker ?? null,
    fanPressure: v.fanPressure.status,
    requiredEspInWg: v.fanPressure.requiredEspInWg,
    resultHash: v.engine.resultHash,
  });
  const pa = pick(A), pb = pick(B);
  const differs = Object.keys(pa).filter((k) => canonical(pa[k as keyof typeof pa]) !== canonical(pb[k as keyof typeof pb]));
  const out = { schema: "pe.converged.compare/1", a: { line: a, ...pa }, b: { line: b, ...pb }, differs };
  return { ...out, compareHash: hashOf(out) };
}

// Shapes of the engine result this module reads (engine: labs/raze-20261219/fans-pod/engine/src/engine.ts).
interface EngineCalc {
  walkMeasuredUnderIn: number;
  endBlocker: { detail: string } | null;
  autoJoins: string[];
  pressure: { status: string; knownInWg: number | null; totalStaticInWg: number | null; withheldBecause: string[] };
}
export interface EngineResult {
  resultHash: string;
  inputs: { capture: string; criteria: string; proposal: string };
  question1_measured: { capturedGapIn: number; axialIn: number; lateralIn: number; reading: string; fidelity: { captureCanAnswerFork: boolean } };
  question2_design: { calcs: { forkRemeasured: EngineCalc | null }; proposal: { selected: string; pairAfter: unknown; criterionIndependent: boolean; calcs: { fork: EngineCalc | null } } };
  question3_native: { asCaptured: { predicted: unknown }; asProposed: { predicted: unknown } };
  handoff: { executable: string[]; personOnly: string[]; withheld: { parameter: string }[] } & Record<string, unknown>;
}
