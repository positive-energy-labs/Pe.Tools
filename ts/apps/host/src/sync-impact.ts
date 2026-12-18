/**
 * J10 · `document.sync.impact`: which design alternatives a synced change reaches, and why. Reads
 * host storage only (zero Revit calls):
 *
 * 1. `compareSyncOccurrences` diffs the two retained captures by element `uniqueId` (two locals of one
 *    central join there, never by document key or element id); syncs of two Sources refuse. A missed
 *    capture is the honest gap.
 * 2. The alternatives' document must be the later sync's document or a local of the same central
 *    (its own syncs name the same Source); anything else refuses before a byte is read.
 * 3. The post-sync world resolves through `DesignSelectionResolver` against the later sync's whole
 *    After basis (key, Source, fence, revision): a named capture of another revision, document or a
 *    rehearsal never stands in for it, whether or not anything is swept.
 * 4. Every alternative at its latest revision is read through the exact-revision proposal reader, so
 *    unreadable proposal bytes or kept evidence are that alternative's named unknowns, never "nothing
 *    to check". It is checked against each synced element: a proposal that edits it (by full
 *    placement), a kept crossing pin whose subject or recorded obstruction it is.
 * 5. Scope `observed-post-sync-path`: each kept pin's path and each proposed round run is swept alone
 *    through `querySpace` over the observed post-sync capture. Other proposed edits are not applied
 *    there, so they are disclosed as unchecked. Only Pe.Space's conclusive `full-clear` (complete
 *    coverage) proves an element left a path; any other verdict, a witness list capped now or when
 *    pinned, or a pin the host never measured is an unknown, never `now-clears` or `unaffected`.
 */
import {
  documentKeySchema,
  subjectOf,
  type DocumentBasisRef,
  type DocumentKey,
} from "@pe/host-contracts/agent";
import type { OpRequestOf, OpResponseOf } from "@pe/host-contracts/operation-types";
import { querySpace, Refused } from "@pe/host-core";
import { DesignAlternatives } from "@pe/host-core/history";
import {
  DesignSelectionResolver,
  keptPins,
  OBSERVED,
  type Proposals,
} from "@pe/host-core/selection";
import { Effect } from "effect";
import { z } from "zod";
import { compareSyncOccurrences, listSyncOccurrences } from "./sync-store.ts";

type SyncImpactRequest = OpRequestOf<"document.sync.impact">;
type Compared = Extract<OpResponseOf<"document.sync.impact">, { status: "compared" }>;
type Affected = Compared["affectedAlternatives"][number];
type SyncImpactFinding = Affected["findings"][number];
type SyncSweepCheck = Affected["checks"][number];
type Synced = { uniqueId: string; elementId: number; change: SyncImpactFinding["change"] };
type Question = Parameters<typeof querySpace>[0]["question"];
type Edit = Proposals["edits"][number];

/** Pe.Space lists at most this many obstructions per sweep (`Replay.Clearance` `MaxObstructions`). */
const MAX_WITNESSES = 64;
/** A sweep's verdict and witnesses, as Pe.Space answers a clearance question. */
const sweepSchema = z.looseObject({
  verdict: z.enum(["full-clear", "full-blocked", "sampled-gap", "unknown"]),
  minClearanceFt: z.number().nullish(),
  obstructions: z.array(z.unknown()),
});
const handleSchema = z.looseObject({
  handle: z.looseObject({
    uniqueId: z.string().optional(),
    linkInstanceUniqueId: z.string().nullish(),
  }),
});
/** Host-document obstructions by unique id: a sync digest names host elements only. */
const hostObstructions = (obstructions: ReadonlyArray<unknown>) =>
  obstructions.flatMap((o) => {
    const parsed = handleSchema.safeParse(o);
    return parsed.success && parsed.data.handle.uniqueId && !parsed.data.handle.linkInstanceUniqueId
      ? [parsed.data.handle.uniqueId]
      : [];
  });

const text = (value: unknown) => (typeof value === "string" ? value : null);
const describe = (s: Synced) => `${s.change} element ${s.uniqueId} (#${s.elementId})`;
const feet = (value: number | null) => (value === null ? "no clearance value" : `${value} ft`);
const refuse = (problem: string, status: number, message: string) =>
  new Refused({ problem, status, message });

/** The round run this scope sweeps for an edit, or why the edit is not checked here. */
const sweptRun = (edit: Edit) => {
  const what = `${edit.kind} ${edit.id}`;
  if (edit.kind === "move" || edit.kind === "remove")
    return `${what} is not applied to the observed post-sync capture; its effect is not checked.`;
  if (!("run" in edit.shape)) return `${what} proposes a box; only runs are swept.`;
  const { start, end, profile } = edit.shape.run;
  if (profile.kind !== "round")
    return `${what} is a rectangular run; its orientation is not swept, so it is not checked.`;
  // A replacement's subject is still in the observed capture, so its own sweep cannot be trusted.
  if (edit.kind === "replace")
    return `${what} replaces ${edit.subject.uniqueId}, which the observed capture still holds; its run is not checked.`;
  return { polyline: [start, end], widthFt: profile.diameterFt, heightFt: profile.diameterFt };
};

export const syncImpact = Effect.fn("SyncHandoff.impact")(function* (request: SyncImpactRequest) {
  // The row carries the document key as a string (the root contract cannot name the agent brand).
  const parsed = documentKeySchema.safeParse(request.document);
  if (!parsed.success)
    return yield* refuse("sync.impact-invalid", 400, `Not a document key: ${request.document}`);
  const document = parsed.data;
  const compared = yield* compareSyncOccurrences(request.before, request.after);
  if (compared.status === "gap") return { status: "gap", gaps: compared.gaps } as const;
  const { diff } = compared;
  const afterBasis = compared.after.after;
  yield* sameModel(document, afterBasis, compared.after.id);
  const synced = new Map<string, Synced>();
  for (const change of ["arrived", "departed", "moved", "changed"] as const)
    for (const e of diff[change]) synced.set(e.uniqueId, { ...e, change });

  // The post-sync world, bound to the whole After basis by the one selection owner.
  const resolver = yield* DesignSelectionResolver;
  const evidence = yield* resolver.evidence({
    document: afterBasis.key,
    selection: { target: { kind: "live", basis: afterBasis }, intent: "live", origin: OBSERVED },
    basis: afterBasis,
    observationId: request.observationId,
  });
  const observationIds =
    evidence.kind === "resolved" ? evidence.records.map((r) => r.observationId) : null;
  const observation: Compared["observation"] =
    evidence.kind === "resolved"
      ? { observationIds: [...(observationIds ?? [])], observedAt: evidence.records[0].observedAt }
      : null;
  const observationGap =
    evidence.kind === "resolved"
      ? null
      : request.observationId === undefined && evidence.gap.kind === "missing-observation"
        ? `No Space capture was taken at sync ${compared.after.id}'s basis (${afterBasis.key} revision ${afterBasis.revision}); nothing was swept again.`
        : `${evidence.gap.kind}: ${evidence.gap.reason}`;

  /** One sweep over exactly the resolved set, with whatever it leaves unknown. */
  const sweep = Effect.fn("SyncHandoff.impactSweep")(function* (
    kind: SyncSweepCheck["kind"],
    id: string,
    question: Question,
  ) {
    if (!observationIds) return null;
    const result = yield* querySpace({ observationIds, basis: afterBasis, question }, null);
    const answer = result.status === "answered" ? sweepSchema.safeParse(result.answer) : null;
    const gap =
      result.status === "gap"
        ? `${text(result.gap?.kind) ?? "gap"}: ${text(result.gap?.reason) ?? ""}`
        : answer?.success
          ? null
          : "The clearance answer could not be read.";
    const sweep = answer?.success ? answer.data : null;
    const check = {
      kind,
      id,
      status: gap ? "gap" : "answered",
      verdict: sweep?.verdict ?? null,
      minClearanceFt: sweep?.minClearanceFt ?? null,
      obstructions: sweep ? hostObstructions(sweep.obstructions) : [],
      gap,
    } satisfies SyncSweepCheck;
    const unknown = gap
      ? `${kind} ${id}: ${gap}`
      : check.verdict !== "full-clear" && check.verdict !== "full-blocked"
        ? `${kind} ${id}: Pe.Space answered ${check.verdict} (incomplete coverage); a synced element it does not name may still block.`
        : (sweep?.obstructions.length ?? 0) >= MAX_WITNESSES
          ? `${kind} ${id}: Pe.Space named only its nearest ${MAX_WITNESSES} obstructions; a synced element beyond them is not seen.`
          : null;
    return { check, unknown };
  });

  const affectedAlternatives: Affected[] = [];
  const otherAlternatives: Array<Compared["otherAlternatives"][number]> = [];
  const store = yield* DesignAlternatives;
  for (const summary of yield* store.list(document)) {
    const view = yield* store.get(summary.alternativeId, summary.latest);
    const alternative = {
      id: view.alternativeId,
      name: view.name,
      revision: view.revision,
      basePointId: view.basePointId,
    };
    const findings: SyncImpactFinding[] = [];
    const checks: SyncSweepCheck[] = [];
    const unknowns = view.gaps.map((g) => `Work ${g.subject} is ${g.reason}.`);
    const find = (
      s: Synced,
      effect: SyncImpactFinding["effect"],
      at: { edit?: string; pin?: string; check?: SyncSweepCheck },
      reason: string,
    ) =>
      findings.push({
        uniqueId: s.uniqueId,
        elementId: s.elementId,
        change: s.change,
        effect,
        edit: at.edit ?? null,
        pin: at.pin ?? null,
        verdict: at.check?.verdict ?? null,
        minClearanceFt: at.check?.minClearanceFt ?? null,
        reason: `${describe(s)} ${reason}`,
      });
    const swept = (
      found: { check: SyncSweepCheck; unknown: string | null } | null,
      at: { edit?: string; pin?: string },
    ) => {
      if (!found) return null;
      const { check, unknown } = found;
      checks.push(check);
      if (unknown) unknowns.push(unknown);
      for (const uid of check.obstructions) {
        const s = synced.get(uid);
        if (s)
          find(
            s,
            "now-blocks",
            { ...at, check },
            `now blocks ${check.kind} ${check.id} of alternative ${view.name}: ${check.verdict}, nearest ${feet(check.minClearanceFt)}.`,
          );
      }
      return check;
    };
    let sweepable = false;

    const proposed = yield* resolver
      .proposals({ id: view.alternativeId, revision: view.revision }, document)
      .pipe(
        Effect.map((read) => read.proposals?.edits ?? []),
        Effect.catchIf(
          (e) => e.problem === "alternative.gap",
          (e) => Effect.sync(() => (unknowns.push(e.message), [])),
        ),
      );
    for (const edit of proposed) {
      // Only a host placement is a synced element: a linked subject is another model's element.
      const target =
        edit.kind !== "add" && edit.subject.placement.linkUniqueId === undefined
          ? synced.get(edit.subject.uniqueId)
          : undefined;
      if (target)
        find(
          target,
          "edit-subject",
          { edit: edit.id },
          `is the subject of ${edit.kind} ${edit.id}.`,
        );
      const run = sweptRun(edit);
      if (typeof run === "string") {
        unknowns.push(run);
        continue;
      }
      sweepable = true;
      const question = { kind: "clearance", clearance: { ...run, clearanceFt: 0 } } as const;
      swept(yield* sweep("edit", edit.id, question), { edit: edit.id });
    }

    const kept = yield* keptPins(view.evidence);
    unknowns.push(...kept.gaps.map((g) => `${g.subject} is ${g.reason}.`));
    for (const pin of kept.pins) {
      const ref = subjectOf(pin.subject);
      const subject =
        ref.keyKind === "UniqueId" && typeof ref.key === "string" && !ref.placement?.links.length
          ? synced.get(ref.key)
          : undefined;
      if (subject)
        find(subject, "pin-subject", { pin: pin.id }, `is the subject of pin ${pin.id}.`);
      const measured = pin.measurement;
      if (measured.by !== "host") {
        unknowns.push(
          `pin ${pin.id} was measured by its caller, not the host; its path is not swept again.`,
        );
        continue;
      }
      sweepable = true;
      const recorded = hostObstructions(measured.obstructions);
      // A capped list when pinned is not every obstruction then: a departed element beyond it, or one
      // a clear path today no longer meets, cannot be ruled out of the pin's past.
      if (measured.obstructions.length >= MAX_WITNESSES)
        unknowns.push(
          `pin ${pin.id}: Pe.Space named only its nearest ${MAX_WITNESSES} obstructions when it was pinned; a synced element beyond them is not seen.`,
        );
      for (const uid of recorded) {
        const s = synced.get(uid);
        if (s)
          find(
            s,
            "pin-obstruction",
            { pin: pin.id },
            `was pin ${pin.id}'s recorded obstruction (${measured.verdict}).`,
          );
      }
      const question = {
        kind: "clearance",
        clearance: { ...measured.clearance, polyline: pin.path },
      } as const;
      const check = swept(yield* sweep("pin", pin.id, question), { pin: pin.id });
      if (!check) continue;
      for (const uid of recorded.filter((u) => synced.has(u) && !check.obstructions.includes(u))) {
        const s = synced.get(uid);
        if (s && check.verdict === "full-clear")
          find(
            s,
            "now-clears",
            { pin: pin.id, check },
            `no longer blocks pin ${pin.id}: ${measured.verdict} when pinned, full-clear now.`,
          );
        else if (s)
          unknowns.push(
            `pin ${pin.id}: ${describe(s)} is not among the sweep's witnesses, but ${check.verdict ?? "a gap"} does not prove it left the path.`,
          );
      }
    }
    if (sweepable && !observationIds && observationGap) unknowns.unshift(observationGap);
    if (sweepable && diff.unlocated)
      unknowns.push(`${diff.unlocated} matching sync rows have no bounds to verify movement.`);

    const [first, ...rest] = findings;
    if (first) {
      affectedAlternatives.push({ alternative, findings: [first, ...rest], checks, unknowns });
      continue;
    }
    otherAlternatives.push({
      alternative,
      status: unknowns.length > 0 ? "unknown" : "unaffected",
      reason:
        unknowns.length > 0
          ? unknowns.join(" ")
          : sweepable
            ? null
            : "It keeps no crossing pin and proposes no edit to check.",
      checks,
      unknowns,
    });
  }
  return {
    status: "compared",
    evaluationScope: "observed-post-sync-path",
    afterBasis,
    arrived: [...diff.arrived],
    departed: [...diff.departed],
    moved: [...diff.moved],
    changed: [...diff.changed],
    unchanged: diff.unchanged,
    observation,
    observationGap,
    affectedAlternatives,
    otherAlternatives,
  } satisfies Compared;
});

/**
 * One model or none: the alternatives' document is the later sync's own, or a local whose own syncs
 * name the same central Source. Element unique IDs join only inside one model.
 */
const sameModel = Effect.fn("SyncHandoff.impactModel")(function* (
  document: DocumentKey,
  after: DocumentBasisRef,
  syncId: string,
) {
  if (document === after.key) return;
  const sources = new Set((yield* listSyncOccurrences(document)).map((o) => o.after.source));
  if (!sources.has(after.source))
    return yield* refuse(
      "selection.document-mismatch",
      409,
      `Sync ${syncId} is of ${after.key} (Source ${after.source}); ${document} has no sync of that central, so its alternatives cannot be checked against it.`,
    );
});
