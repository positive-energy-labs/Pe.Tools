/**
 * The Fans Pod engine: one pure, synchronous function from (capture, criteria, proposal) to one
 * result artifact. The same bundled bytes (`engine/engine.mjs`) run in the CLI, in Chromium and
 * under an agent's shell, so the three consumers cannot disagree about a number.
 *
 * The calculation itself is the first-party library, unmodified: `@pe/ducts-domain`'s
 * `suggestRoster`, `resolveInputs` and `buildCalc`. What the Pod adds is the seam the product lacks
 * offline: it re-measures the capture's open-end neighbourhoods under the RESOLVED auto-join gap
 * (`measure.ts`) before the walk runs, instead of letting the walk trust flags C# stamped under the
 * capture's gap. Everything else is evidence about that seam and the honest limits of the capture.
 */
import { nativeResponseSchema } from "../../../../../ts/packages/host-contracts/src/decoders.ts";
import { suggestRoster } from "../../../../../ts/products/ducts/domain/src/roster.ts";
import { END_KEY, resolveInputs } from "../../../../../ts/products/ducts/domain/src/calc/inputs.ts";
import { buildCalc } from "../../../../../ts/products/ducts/domain/src/fans/calc/build.ts";
import { isCompleteClaim } from "../../../../../ts/products/ducts/domain/src/fans/calc/encounters.ts";
import {
  DUCTS_DEFAULT_CRITERIA,
  type DuctsCriteriaValues,
} from "../../../../../ts/products/ducts/contract/src/duct-inputs.ts";
import { canonical, hashOf, sha256 } from "./canonical.ts";
import { measurePair, remeasure, type Capture, type El } from "./measure.ts";
import { NATIVE, predictJoin } from "./heal-gates.ts";

export const ENGINE = { id: "fans-pod-engine", version: "0.1.0" } as const;

export interface CriteriaFork {
  schema: "pe.fans-pod.criteria/1";
  /** Where the upstream values come from (`DUCTS_DEFAULT_CRITERIA`, the firm tier's default). */
  upstream: { ref: string; criteria: DuctsCriteriaValues };
  /** Only the cells this fork changes; each names its upstream value so drift is visible. */
  forks: Partial<Record<keyof DuctsCriteriaValues, { value: unknown; upstreamValue: unknown; by: string; why: string }>>;
}

export interface Alternative {
  id: string;
  label: string;
  /** What the alternative does to the model, if anything. `move` translates a set of elements together. */
  edits: (
    | { kind: "move"; elementIds: number[]; deltaFt: [number, number, number] | "close-gap" }
    | { kind: "connect"; end: string; other: string }
  )[];
  /** A person's ruling the calc should run under (e.g. an end ruled capped). */
  endRulings?: { elementId: number; connector: number; verdict: "capped" }[];
  note?: string;
}
export interface Proposal {
  schema: "pe.fans-pod.proposal/1";
  id: string;
  fan: { unitId: number; portIndex: number };
  /** The open end and the partner the proposal is about. */
  end: { elementId: number; connector: number };
  partner: { elementId: number; connector: number };
  /** The airflow slot a terminal's design flow is read from (the replay test's choice). */
  terminalFlowSlot: string;
  selected: string;
  alternatives: Alternative[];
}

export interface RunInput {
  capture: unknown;
  criteria: CriteriaFork;
  proposal: Proposal;
}

const keyOf = (r: { elementId: number; connector: number }) => `${r.elementId}:${r.connector}`;
const r6 = (x: number | null | undefined) => (x == null ? null : Math.round(x * 1e6) / 1e6);

/** The criteria a firm file states after the fork's cells are applied over upstream. */
export function forkedCriteria(fork: CriteriaFork): DuctsCriteriaValues {
  const out = structuredClone(fork.upstream.criteria) as Record<string, unknown>;
  for (const [k, f] of Object.entries(fork.forks)) if (f) out[k] = f.value;
  return out as DuctsCriteriaValues;
}

/** Pressure as a claim, never as a bare number: a full total is stated only for a complete calc. */
function pressureOf(calc: ReturnType<typeof buildCalc>) {
  const complete = isCompleteClaim(calc.claim);
  const claim = calc.claim as { kind: string; knownInWg?: number; blockingIds?: readonly string[]; coverage?: readonly { kind: string; ref: string }[] };
  return {
    status: complete ? ("complete" as const) : ("incomplete" as const),
    /** Known losses on what was walked; a floor, not a total, while incomplete. */
    knownInWg: r6(claim.knownInWg ?? 0),
    /** The full total static (required ESP). Null unless the domain certified the calc complete. */
    totalStaticInWg: complete ? r6(calc.totals.requiredEspInWg) : null,
    withheldBecause: complete
      ? []
      : [
          ...(claim.blockingIds ?? []).map((id) => `blocker ${id}`),
          ...(claim.coverage ?? []).map((c) => `${c.kind}: ${c.ref}`),
        ],
    sides: Object.fromEntries(
      (["supply", "return"] as const).map((s) => [
        s,
        {
          paths: calc.paths.filter((p) => p.side === s).length,
          knownInWg: r6(calc.totals[s].knownInWg),
          flowCfm: calc.fan.flowCfm ?? null,
        },
      ]),
    ),
  };
}

function calcUnder(capture: Capture, gapCriteria: DuctsCriteriaValues, criteriaRef: string, proposal: Proposal, endRulings: Alternative["endRulings"] = []) {
  const snapshot = nativeResponseSchema("ducts.snapshot.walk").parse(capture);
  const { fans, suggestions } = suggestRoster(snapshot);
  const work = {
    assumptions: Object.fromEntries(
      endRulings.map((r) => [
        END_KEY(r),
        { value: { kind: "verdict", verdict: "capped" }, by: "human", ref: "pod:proposal" },
      ]),
    ),
  };
  const inputs = resolveInputs({
    snapshot,
    work: work as never,
    firm: { version: criteriaRef, criteria: gapCriteria },
    terminalFlow: { slot: proposal.terminalFlowSlot, ref: "pod:proposal/terminalFlowSlot" },
  });
  const calc = buildCalc({ snapshot, grids: {}, inputs, roster: [...fans, ...suggestions], fan: proposal.fan });
  const endBlocker = calc.blockers.find((b) => b.elementId === proposal.end.elementId && b.connector === proposal.end.connector);
  return {
    criterion: {
      autoJoinGapIn: inputs.criteria.autoJoinGapIn.value,
      source: inputs.criteria.autoJoinGapIn.source,
      ref: inputs.criteria.autoJoinGapIn.ref,
    },
    /** The gap the walk's neighbourhood was actually measured under. */
    walkMeasuredUnderIn: snapshot.tolerances?.autoJoinGapIn ?? null,
    roster: [...fans, ...suggestions].map((f) => ({ unitId: f.unitId, portIndex: f.portIndex, tag: f.tag, source: f.source })),
    basis: calc.basis,
    pressure: pressureOf(calc),
    blockers: calc.blockers.map((b) => ({ id: b.id, kind: b.kind, detail: b.detail })),
    autoJoins: calc.notes.filter((n) => n.kind === "auto-join").map((n) => n.text),
    endBlocker: endBlocker ? { id: endBlocker.id, detail: endBlocker.detail } : null,
    walkedElementIds: [...calc.walkedElementIds].sort((a, b) => a - b),
    returnPaths: calc.paths.filter((p) => p.side === "return").length,
  };
}

/** The capture with a set of elements translated together, connections between them kept. */
function moved(capture: Capture, ids: readonly number[], d: readonly number[]): Capture {
  const set = new Set(ids);
  const t = (p: readonly number[]) => p.map((x, i) => Math.round((x + d[i]!) * 1e6) / 1e6);
  const move = <E extends El>(e: E): E =>
    !set.has(e.id)
      ? e
      : {
          ...e,
          ...(e.point ? { point: t(e.point) } : {}),
          ...(e.polyline ? { polyline: e.polyline.map(t) } : {}),
          connectors: e.connectors.map((c) => ({ ...c, point: t(c.point) })),
        };
  // Moving parts changes every open end's neighbourhood; C#'s measured ports are re-derived below,
  // but faces and bodies of a moved element would be stale, so the proposal drops them (labelled).
  return {
    ...capture,
    nodes: capture.nodes.map(move),
    segments: capture.segments.map(move),
    issues: capture.issues.map((i) =>
      i.near ? { ...i, near: { ...i.near, faces: [], bodies: [] } } : i,
    ),
  };
}

/** The observed state of one element that a hand edit would change: what the native script re-reads. */
export function observedState(e: El) {
  return {
    elementId: e.id,
    uniqueId: e.uniqueId ?? null,
    category: e.category ?? null,
    family: e.family ?? null,
    type: e.type ?? null,
    point: e.point ? e.point.map((x) => r6(x)) : null,
    polyline: e.polyline ? e.polyline.map((p) => p.map((x) => r6(x))) : null,
    connectors: [...e.connectors]
      .sort((a, b) => a.index - b.index)
      .map((c) => ({
        index: c.index,
        point: c.point.map((x) => r6(x)),
        widthIn: r6(c.widthIn),
        heightIn: r6(c.heightIn),
        diameterIn: r6(c.diameterIn),
        connectedTo: c.connectedTo ? keyOf(c.connectedTo) : null,
      })),
  };
}

export function run(input: RunInput) {
  const capture = input.capture as Capture & { document?: { title?: string; readAt?: string } };
  const { criteria: fork, proposal } = input;
  const els = new Map([...capture.nodes, ...capture.segments].map((e) => [e.id, e] as const));
  const upstream = fork.upstream.criteria;
  const forked = forkedCriteria(fork);
  const inputsHash = {
    capture: sha256(canonical(capture)),
    criteria: hashOf(fork),
    proposal: hashOf(proposal),
  };
  const criteriaRef = `fork:${inputsHash.criteria.slice(0, 12)}`;

  // Q1: what did Revit measure? The scalar C# stored, and the signed split it hides.
  const self = els.get(proposal.end.elementId)!;
  const selfPort = self.connectors.find((c) => c.index === proposal.end.connector)!;
  const mate = els.get(proposal.partner.elementId)!;
  const matePort = mate.connectors.find((c) => c.index === proposal.partner.connector)!;
  const pair = measurePair(self, selfPort, mate, matePort, forked.autoJoinGapIn);
  const capturedPort = capture.issues
    .find((i) => i.kind === "open-end" && i.elementId === proposal.end.elementId && i.connector === proposal.end.connector)
    ?.near?.ports.find((p) => p.elementId === proposal.partner.elementId && p.connector === proposal.partner.connector);

  // Q2: how should the design treat it? Three runs of the unmodified first-party calc.
  const re = {
    upstream: remeasure(capture, upstream.autoJoinGapIn),
    fork: remeasure(capture, forked.autoJoinGapIn),
  };
  const calcs = {
    /** Upstream firm (3 in) on the capture as read: the baseline. */
    upstream: calcUnder(capture, upstream, "upstream", proposal),
    /** The fork's 4 in resolved, but the walk fed the capture's 3 in flags: the product's offline path today. */
    forkAsCaptured: calcUnder(capture, forked, criteriaRef, proposal),
    /** The fork's 4 in resolved AND the neighbourhood re-measured under it from raw geometry. */
    forkRemeasured: re.fork.sufficient ? calcUnder(re.fork.snapshot, forked, criteriaRef, proposal) : null,
  };

  // The proposal: the selected alternative applied to the capture, then the same calc under both gaps.
  const alt = proposal.alternatives.find((a) => a.id === proposal.selected);
  if (!alt) throw new Error(`proposal.selected '${proposal.selected}' names no alternative`);
  const closeGap = matePort.point.map((x, i) => selfPort.point[i]! - x);
  const moves = alt.edits.flatMap((e) =>
    e.kind === "move" ? [{ ...e, deltaFt: (e.deltaFt === "close-gap" ? closeGap : e.deltaFt).map((x) => r6(x)!) }] : [],
  );
  let proposed = capture;
  for (const m of moves) proposed = moved(proposed, m.elementIds, m.deltaFt);
  const proposedEls = new Map([...proposed.nodes, ...proposed.segments].map((e) => [e.id, e] as const));
  const pSelf = proposedEls.get(self.id)!, pMate = proposedEls.get(mate.id)!;
  const pPair = measurePair(pSelf, pSelf.connectors.find((c) => c.index === selfPort.index)!, pMate, pMate.connectors.find((c) => c.index === matePort.index)!, forked.autoJoinGapIn);
  const proposedRe = { upstream: remeasure(proposed, upstream.autoJoinGapIn), fork: remeasure(proposed, forked.autoJoinGapIn) };
  const proposalCalcs = {
    upstream: proposedRe.upstream.sufficient ? calcUnder(proposedRe.upstream.snapshot, upstream, "upstream", proposal, alt.endRulings) : null,
    fork: proposedRe.fork.sufficient ? calcUnder(proposedRe.fork.snapshot, forked, criteriaRef, proposal, alt.endRulings) : null,
  };

  // Q3: what can Revit's healer do? Predicted for the pair as captured and as proposed.
  const heal = {
    asCaptured: predictJoin(els, proposal.end, proposal.partner),
    asProposed: predictJoin(proposedEls, proposal.end, proposal.partner),
    nativeJoinGapIn: NATIVE.joinGapIn,
    note: "DuctHealer.JoinGapIn is the compile-time constant DuctHealth.AutoJoinGapIn (3 in); no firm or fork criterion reaches it.",
  };

  const handoff = handoffOf({ capture, alt, moves, heal, proposal, calcs, proposalCalcs, inputsHash, els, proposedEls, pPair });

  const scene = {
    elements: [...capture.nodes, ...capture.segments].map((e) => ({
      id: e.id,
      kind: e.kind,
      label: (e as { facts?: { key: string; text?: string }[] }).facts?.find((f) => f.key === "mark")?.text ?? `${e.family ?? e.kind} ${e.id}`,
      point: e.point ?? null,
      polyline: e.polyline ?? null,
      connectors: e.connectors.map((c) => ({ index: c.index, point: c.point, facing: c.facing ?? null, open: !c.connectedTo, w: c.widthIn ?? null, h: c.heightIn ?? null })),
    })),
    moved: moves.flatMap((m) => m.elementIds.map((id) => ({ id, deltaFt: m.deltaFt }))),
  };

  const body = {
    schema: "pe.fans-pod.result/1",
    engine: ENGINE,
    inputs: inputsHash,
    document: { title: capture.document?.title ?? null, readAt: capture.document?.readAt ?? null },
    criteria: {
      upstream: { ref: fork.upstream.ref, autoJoinGapIn: upstream.autoJoinGapIn },
      fork: Object.fromEntries(Object.entries(fork.forks).map(([k, f]) => [k, { value: f!.value, upstreamValue: f!.upstreamValue, by: f!.by, why: f!.why }])),
      resolvedRef: criteriaRef,
    },
    question1_measured: {
      pair: `${keyOf(proposal.end)} -> ${keyOf(proposal.partner)}`,
      capturedGapIn: capturedPort?.gapIn ?? null,
      capturedAutoJoin: capturedPort?.autoJoin ?? null,
      capturedUnderIn: capture.tolerances?.autoJoinGapIn ?? null,
      remeasuredGapIn: r6(pair.gapIn),
      axialIn: r6(pair.axialIn),
      lateralIn: r6(pair.lateralIn),
      facingDot: r6(pair.facingDot),
      reading:
        pair.axialIn != null && pair.axialIn < 0
          ? `not a gap: the partner port sits ${Math.abs(pair.axialIn).toFixed(3)} in BEHIND this end's face (the parts overlap) and ${pair.lateralIn!.toFixed(3)} in off its axis; C# stores only the unsigned distance`
          : `a gap of ${pair.axialIn?.toFixed(3)} in along the axis and ${pair.lateralIn?.toFixed(3)} in off it`,
      fidelity: {
        portsRemeasured: re.upstream.ends.flatMap((e) => e.ports).filter((p) => p.answer === "remeasured").length,
        portsThresholdOnly: re.fork.ends.flatMap((e) => e.ports).filter((p) => p.answer === "threshold-only").length,
        portsUnanswerable: re.fork.ends.flatMap((e) => e.ports).filter((p) => p.answer === "unanswerable").length,
        driftAtCaptureThreshold: re.upstream.ends.flatMap((e) => e.ports.filter((p) => p.driftAtCaptureThreshold.length).map((p) => ({ port: keyOf(p), fields: p.driftAtCaptureThreshold }))),
        captureCanAnswerFork: re.fork.sufficient,
        insufficient: re.fork.insufficient,
      },
      ports: re.fork.ends.flatMap((e) =>
        e.ports.map((p) => ({
          end: `${e.elementId}:${e.connector}`,
          port: keyOf(p),
          gapIn: r6(p.gapIn),
          axialIn: r6(p.axialIn),
          lateralIn: r6(p.lateralIn),
          opposed: p.opposed,
          aligned: p.aligned,
          autoJoinAtUpstream: re.upstream.ends.find((u) => u.issueId === e.issueId)!.ports.find((u) => keyOf(u) === keyOf(p))!.autoJoin,
          autoJoinAtFork: p.autoJoin,
          capturedAutoJoin: p.captured.autoJoin,
          answer: p.answer,
        })),
      ),
    },
    question2_design: {
      calcs,
      bugReproduced:
        calcs.forkAsCaptured.criterion.autoJoinGapIn === forked.autoJoinGapIn &&
        calcs.forkAsCaptured.walkMeasuredUnderIn === upstream.autoJoinGapIn &&
        calcs.forkAsCaptured.endBlocker != null &&
        calcs.forkRemeasured != null &&
        calcs.forkRemeasured.endBlocker === null,
      proposal: {
        id: proposal.id,
        selected: alt.id,
        label: alt.label,
        moves,
        pairAfter: { gapIn: r6(pPair.gapIn), axialIn: r6(pPair.axialIn), lateralIn: r6(pPair.lateralIn) },
        calcs: proposalCalcs,
        /** Null when the capture cannot answer one of the two gaps: unknown, never a guessed "no". */
        criterionIndependent:
          proposalCalcs.upstream == null || proposalCalcs.fork == null
            ? null
            : canonical(proposalCalcs.upstream.blockers) === canonical(proposalCalcs.fork.blockers) &&
              canonical(proposalCalcs.upstream.pressure) === canonical(proposalCalcs.fork.pressure),
        facesAndBodiesDropped: moves.length > 0,
      },
    },
    question3_native: heal,
    handoff,
    scene,
  };
  return { ...body, resultHash: hashOf(body) };
}

function handoffOf(x: {
  capture: Capture & { document?: { title?: string; readAt?: string } };
  alt: Alternative;
  moves: { elementIds: number[]; deltaFt: number[] }[];
  heal: { asCaptured: ReturnType<typeof predictJoin>; asProposed: ReturnType<typeof predictJoin> };
  proposal: Proposal;
  calcs: { forkRemeasured: ReturnType<typeof calcUnder> | null; forkAsCaptured: ReturnType<typeof calcUnder> };
  proposalCalcs: { fork: ReturnType<typeof calcUnder> | null };
  inputsHash: Record<string, string>;
  els: ReadonlyMap<number, El>;
  proposedEls: ReadonlyMap<number, El>;
  pPair: ReturnType<typeof measurePair>;
}) {
  const ids = [...new Set([x.proposal.end.elementId, x.proposal.partner.elementId, ...x.moves.flatMap((m) => m.elementIds)])].sort((a, b) => a - b);
  const targets = ids.map((id) => {
    const expected = observedState(x.els.get(id)!);
    return { elementId: id, uniqueId: expected.uniqueId, role: x.moves.some((m) => m.elementIds.includes(id)) ? "moved" : "partner (read only)", expected, fingerprint: hashOf(expected) };
  });
  const steps = [
    ...x.moves.map((m, i) => ({
      id: `move-${i + 1}`,
      kind: "move" as const,
      authority: "pod-script" as const,
      elementIds: m.elementIds,
      deltaFt: m.deltaFt,
      /** Joints from a moved element to one that stays: each would stretch or break. Empty means a rigid move. */
      connectionsLeavingSet: m.elementIds.flatMap((id) =>
        x.els.get(id)!.connectors.flatMap((c) =>
          c.connectedTo && !m.elementIds.includes(c.connectedTo.elementId) ? [`${id}:${c.index} -> ${keyOf(c.connectedTo)}`] : [],
        ),
      ),
      expectAfter: m.elementIds.flatMap((id) => {
        const e = x.proposedEls.get(id)!;
        return e.connectors.map((c) => ({ connector: `${id}:${c.index}`, point: c.point.map((v) => r6(v)) }));
      }),
    })),
    ...x.alt.edits
      .filter((e) => e.kind === "connect")
      .map((e, i) => ({
        id: `connect-${i + 1}`,
        kind: "connect" as const,
        authority: "person" as const,
        end: (e as { end: string }).end,
        other: (e as { other: string }).other,
        nativeHealPrediction: x.heal.asProposed.predicted,
        why: "DuctHealer refuses this join (see prediction); joining equipment to equipment, or across a size change, is a person's act. The Pod never performs it.",
      })),
  ];
  const fc = x.proposalCalcs.fork ?? x.calcs.forkRemeasured ?? x.calcs.forkAsCaptured;
  return {
    schema: "pe.fans-pod.native-handoff/1",
    for: { documentTitle: x.capture.document?.title ?? null, captureReadAt: x.capture.document?.readAt ?? null, captureSha256: x.inputsHash.capture },
    basis: { proposal: x.proposal.id, alternative: x.alt.id, inputs: x.inputsHash },
    tolerance: { pointFt: 0.001, sizeIn: 0.01 },
    targets,
    steps,
    executable: steps.filter((s) => s.authority === "pod-script").map((s) => s.id),
    personOnly: steps.filter((s) => s.authority === "person").map((s) => s.id),
    withheld: fc.pressure.status === "complete"
      ? []
      : [{ parameter: "PE_M_Fan_ExternalStaticPressure", elementId: x.proposal.fan.unitId, why: `no full total static: ${fc.pressure.withheldBecause.join("; ")}` }],
    probes: [
      {
        id: "heal-preview-as-captured",
        op: "ducts.heal",
        preview: true,
        request: { groups: [{ group: "g6811111", items: [{ key: "fc4-fr1", kind: "join", end: x.heal.asCaptured.request.end, other: x.heal.asCaptured.request.other }] }] },
        expect: x.heal.asCaptured.predicted,
      },
    ],
  };
}
