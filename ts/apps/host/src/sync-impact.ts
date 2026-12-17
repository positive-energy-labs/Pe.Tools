/**
 * J10 · `document.sync.impact`: which design alternatives a synced change reaches, and why. Reads
 * host storage only (zero Revit calls):
 *
 * 1. `compareSyncOccurrences` diffs the two retained captures by element `uniqueId` (two locals of one
 *    central join there, never by document key or element id). A missed capture is the honest gap.
 * 2. Every alternative of `document`, at its latest revision, is checked against each synced element:
 *    a proposal that edits it, a kept crossing pin whose subject or recorded obstruction it is.
 * 3. The pins' paths (with their host-swept profile) and each proposed run are swept again through
 *    `querySpace` over the Space capture at the later sync's own basis (or the named one): the synced
 *    element now blocks, or no longer blocks, with the engine's verdict and clearance. Without such a
 *    capture nothing is swept, and no alternative with something to sweep is called unaffected.
 */
import {
  SPACE_PROPOSALS_ROUTE,
  documentKeySchema,
  subjectOf,
  type DocumentBasisRef,
} from "@pe/host-contracts/agent";
import type { OpRequestOf, OpResponseOf } from "@pe/host-contracts/operation-types";
import { querySpace, Refused, SpaceObservations } from "@pe/host-core";
import { DesignAlternatives } from "@pe/host-core/history";
import { keptPins } from "@pe/host-core/selection";
import { Effect, Option } from "effect";
import { z } from "zod";
import { compareSyncOccurrences } from "./sync-store.ts";

type SyncImpactRequest = OpRequestOf<"document.sync.impact">;
type Compared = Extract<OpResponseOf<"document.sync.impact">, { status: "compared" }>;
type SyncImpactFinding = Compared["affectedAlternatives"][number]["findings"][number];
type SyncSweepCheck = Compared["affectedAlternatives"][number]["checks"][number];
type Synced = { uniqueId: string; elementId: number; change: SyncImpactFinding["change"] };
type Question = Parameters<typeof querySpace>[0]["question"];

const xyz = z.tuple([z.number(), z.number(), z.number()]);
/** The proposed runs of an alternative's `space-proposals` Work (`add` and `replace` only). */
const editsSchema = z.looseObject({
  edits: z.array(
    z.looseObject({
      id: z.string(),
      kind: z.string(),
      subject: z.looseObject({ uniqueId: z.string() }).optional(),
      shape: z
        .looseObject({
          run: z
            .looseObject({
              start: xyz,
              end: xyz,
              profile: z.union([
                z.looseObject({ kind: z.literal("round"), diameterFt: z.number() }),
                z.looseObject({
                  kind: z.literal("rect"),
                  widthFt: z.number(),
                  heightFt: z.number(),
                }),
              ]),
            })
            .optional(),
        })
        .optional(),
    }),
  ),
});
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

export const syncImpact = Effect.fn("SyncHandoff.impact")(function* (request: SyncImpactRequest) {
  const compared = yield* compareSyncOccurrences(request.before, request.after);
  if (compared.status === "gap") return { status: "gap", gaps: compared.gaps } as const;
  const { diff } = compared;
  const afterBasis = compared.after.after;
  const synced = new Map<string, Synced>();
  for (const change of ["arrived", "departed", "moved", "changed"] as const)
    for (const e of diff[change]) synced.set(e.uniqueId, { ...e, change });

  // The post-sync world: one named capture, or the captures Revit took at the later sync's basis.
  const observations = yield* SpaceObservations;
  let observationGap: string | null = null;
  let observation: Compared["observation"] = null;
  let selector: { observationId: string } | { basis: typeof afterBasis } | null = null;
  if (request.observationId) {
    const named = yield* observations.getById(request.observationId);
    if (Option.isNone(named) || named.value.origin.kind !== "observed")
      observationGap = `No observed Space capture ${request.observationId} is stored.`;
    else selector = { observationId: request.observationId };
  } else if ((yield* observations.getByBasis(afterBasis)).length === 0)
    observationGap = `No Space capture was taken at sync ${compared.after.id}'s basis (${afterBasis.key} revision ${afterBasis.revision}); nothing was swept again.`;
  else selector = { basis: afterBasis };

  const sweep = Effect.fn("SyncHandoff.impactSweep")(function* (
    kind: SyncSweepCheck["kind"],
    id: string,
    question: Question,
  ) {
    if (!selector) return null;
    const result = yield* querySpace({ ...selector, question }, null);
    if (result.provenance && !observation)
      observation = {
        observationIds: [...result.provenance.observationIds],
        observedAt: result.provenance.observedAt,
      };
    const answer = result.status === "answered" ? sweepSchema.safeParse(result.answer) : null;
    const gap =
      result.status === "gap"
        ? `${text(result.gap?.kind) ?? "gap"}: ${text(result.gap?.reason) ?? ""}`
        : answer?.success
          ? null
          : "The clearance answer could not be read.";
    return {
      kind,
      id,
      status: gap ? "gap" : "answered",
      verdict: answer?.success ? answer.data.verdict : null,
      minClearanceFt: answer?.success ? (answer.data.minClearanceFt ?? null) : null,
      obstructions: answer?.success ? hostObstructions(answer.data.obstructions) : [],
      gap,
    } satisfies SyncSweepCheck;
  });

  const affectedAlternatives: Array<Compared["affectedAlternatives"][number]> = [];
  const otherAlternatives: Array<Compared["otherAlternatives"][number]> = [];
  const store = yield* DesignAlternatives;
  // The row carries the document key as a string (the root contract cannot name the agent brand).
  const document = documentKeySchema.safeParse(request.document);
  if (!document.success)
    return yield* new Refused({
      problem: "sync.impact-invalid",
      status: 400,
      message: `Not a document key: ${request.document}`,
    });
  for (const summary of yield* store.list(document.data)) {
    const view = yield* store.get(summary.alternativeId, summary.latest);
    const alternative = {
      id: view.alternativeId,
      name: view.name,
      revision: view.revision,
      basePointId: view.basePointId,
    };
    const findings: SyncImpactFinding[] = [];
    const checks: SyncSweepCheck[] = [];
    const notes: string[] = [];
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
    const swept = (check: SyncSweepCheck | null, at: { edit?: string; pin?: string }) => {
      if (!check) return;
      checks.push(check);
      if (check.status === "gap") notes.push(`${check.kind} ${check.id}: ${check.gap}`);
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
    };

    const proposals = view.docs.find((d) => d.key.route === SPACE_PROPOSALS_ROUTE);
    const edits = proposals ? editsSchema.safeParse(proposals.doc) : null;
    if (edits && !edits.success) notes.push("Its space-proposals could not be read.");
    for (const edit of edits?.success ? edits.data.edits : []) {
      const target = edit.subject && synced.get(edit.subject.uniqueId);
      if (target)
        find(
          target,
          "edit-subject",
          { edit: edit.id },
          `is the subject of ${edit.kind} ${edit.id}.`,
        );
      const run = edit.shape?.run;
      if (!run) continue;
      const [widthFt, heightFt] =
        run.profile.kind === "round"
          ? [run.profile.diameterFt, run.profile.diameterFt]
          : [run.profile.widthFt, run.profile.heightFt];
      const polyline = [run.start, run.end];
      const question = {
        kind: "clearance",
        clearance: { polyline, widthFt, heightFt, clearanceFt: 0 },
      } as const;
      swept(yield* sweep("edit", edit.id, question), { edit: edit.id });
    }

    const kept = yield* keptPins(view.evidence);
    notes.push(...kept.gaps.map((g) => `${g.subject}: ${g.reason}`));
    for (const pin of kept.pins) {
      const ref = subjectOf(pin.subject);
      const subject =
        ref.keyKind === "UniqueId" && typeof ref.key === "string" && !ref.placement?.links.length
          ? synced.get(ref.key)
          : undefined;
      if (subject)
        find(subject, "pin-subject", { pin: pin.id }, `is the subject of pin ${pin.id}.`);
      const measured = pin.measurement;
      if (measured.by !== "host") continue;
      const recorded = hostObstructions(measured.obstructions);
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
      const check = yield* sweep("pin", pin.id, question);
      swept(check, { pin: pin.id });
      if (check?.status !== "answered") continue;
      for (const uid of recorded.filter((u) => !check.obstructions.includes(u))) {
        const s = synced.get(uid);
        if (s)
          find(
            s,
            "now-clears",
            { pin: pin.id, check },
            `no longer blocks pin ${pin.id}: ${measured.verdict} when pinned, ${check.verdict} now, nearest ${feet(check.minClearanceFt)}.`,
          );
      }
    }

    if (findings.length > 0) {
      const [first, ...rest] = findings;
      affectedAlternatives.push({ alternative, findings: [first!, ...rest], checks });
      continue;
    }
    const sweepable = checks.length > 0 || (!selector && hasSweepable(edits, kept.pins.length));
    const unknown = notes.length > 0 || (!selector && sweepable);
    otherAlternatives.push({
      alternative,
      status: unknown ? "unknown" : "unaffected",
      reason: unknown
        ? [...(selector ? [] : [observationGap!]), ...notes].join(" ")
        : checks.length
          ? null
          : "It keeps no crossing pin and proposes no run to check.",
      checks,
    });
  }
  if (!observation && selector) observation = yield* observedAt(selector, afterBasis);
  return {
    status: "compared",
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

const hasSweepable = (
  edits: z.ZodSafeParseResult<z.output<typeof editsSchema>> | null,
  pins: number,
) => pins > 0 || (edits?.success === true && edits.data.edits.some((e) => e.shape?.run));

/** The captures a selector names, when no sweep ran to report them. */
const observedAt = Effect.fn("SyncHandoff.impactObservation")(function* (
  selector: { observationId: string } | { basis: DocumentBasisRef },
  afterBasis: DocumentBasisRef,
) {
  const observations = yield* SpaceObservations;
  const records =
    "observationId" in selector
      ? Option.toArray(yield* observations.getById(selector.observationId))
      : yield* observations.getByBasis(afterBasis);
  const [newest] = records;
  return newest
    ? {
        observationIds: records.map((r) => r.observationId),
        observedAt: newest.observedAt,
      }
    : null;
});
