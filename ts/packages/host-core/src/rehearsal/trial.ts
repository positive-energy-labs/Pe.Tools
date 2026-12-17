/**
 * Trial identities (ADR 0075, J9): the one site where an element a rehearsal created leaves the
 * host, and the one refusal real writes give a trial identity. The spelling and its schema are
 * host-contracts' (`trialIdentitySchema`); this module mints, re-spells and recognises it.
 *
 * - Out: every rehearsal answer the host gives names each created element as
 *   `trial:<run>:<uniqueId>` or `trial:<run>:#<elementId>`. Elements that already existed keep their
 *   real ids: they are real, and comparing against observed answers needs them.
 * - In: a real write (a journal step, a Work put) carrying a trial identity is refused
 *   `rehearsal.not-reality`. Rehearsal observation ids are not barred: reads already isolate them.
 *
 * Re-spelling reads typed positions only. A number is an ElementId only where the answer's record
 * declares one (`RehearsalAnswer` for `rehearsal.run`; Handle and RegionRebaseSubject in a Space
 * answer); a section number or connector index is never re-spelled. A created UniqueId is an exact
 * GUID-shaped token, so free text naming it is re-spelled by exact match.
 *
 * The bare ids stay inside the host (the kept run row needs them to recognise its elements).
 *
 * Why a namespace and not a remembered list of bare ids: Revit may reuse a rolled-back ElementId,
 * and a UniqueId is the episode GUID plus that ElementId, so a remembered bare id could later name a
 * real element (and bar it forever). A namespaced id can never name a real element.
 *
 * Portable: no Node module.
 */
import {
  TRIAL_IDENTITY_PATTERN,
  trialIdentitySchema,
  type TrialIdentity,
} from "@pe/host-contracts/agent";
import type { OpResponseOf } from "@pe/host-contracts/operation-types";
import { Effect, Option } from "effect";
import { Refused } from "../services.ts";
import type { RehearsalOutcome } from "./outcome.ts";
import { RehearsalOutcomes } from "./store.ts";

type RehearsalAnswer = OpResponseOf<"rehearsal.run">;
type SpaceQueryResult = OpResponseOf<"space.query">;

/** The one spelling of a created element of `run`: its UniqueId, or its ElementId as `#<id>`. */
export const trialIdentity = (run: string, element: string | number): TrialIdentity =>
  trialIdentitySchema.parse(
    `trial:${run}:${typeof element === "number" ? `#${element}` : element}`,
  );

const CONTAINED = new RegExp(TRIAL_IDENTITY_PATTERN, "i");

/**
 * The first trial identity anywhere in a value bound for a real write (any string or object key,
 * embedded or whole, in any letter case), else null. This is a refusal, not a re-spelling: any
 * text in the spelling is barred, wherever it sits.
 */
const trialIdentityIn = (value: unknown): string | null => {
  const stack: unknown[] = [value];
  while (stack.length > 0) {
    const next = stack.pop();
    if (typeof next === "string") {
      const hit = CONTAINED.exec(next);
      if (hit) return hit[0];
    } else if (Array.isArray(next)) stack.push(...next);
    else if (next !== null && typeof next === "object")
      for (const [key, inner] of Object.entries(next)) stack.push(key, inner);
  }
  return null;
};

/**
 * Revit spells a UniqueId as the episode GUID, a dash and the ElementId in 8 hex digits, so a
 * created UniqueId also names its created ElementId (Inferred from Revit's documented format).
 */
const ELEMENT_SUFFIX =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}-([0-9a-f]{8})$/i;
const escape = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** One run's created elements, re-spelled at a typed position (an ElementId, a UniqueId) or in text. */
const spelling = (
  run: string,
  createdUniqueIds: ReadonlyArray<string>,
  createdElementIds: ReadonlyArray<number> = [],
) => {
  const created = [...new Set(createdUniqueIds.filter((u) => u.length > 0))];
  const byUid = new Map(created.map((u) => [u.toLowerCase(), trialIdentity(run, u)]));
  const byElement = new Map<number, TrialIdentity>(
    [
      ...created.flatMap((u) => {
        const hex = ELEMENT_SUFFIX.exec(u)?.[1];
        return hex === undefined ? [] : [Number.parseInt(hex, 16)];
      }),
      ...createdElementIds,
    ].map((id) => [id, trialIdentity(run, id)] as const),
  );
  // Idempotent: a UniqueId already in its trial spelling is not spelled again.
  const named =
    created.length === 0
      ? null
      : new RegExp(`(?<!trial:[0-9a-f-]{36}:)(?:${created.map(escape).join("|")})`, "gi");
  const text = (s: string) =>
    named === null ? s : s.replace(named, (hit) => byUid.get(hit.toLowerCase()) ?? hit);
  return {
    created: created.length > 0,
    element: (id: number): number | TrialIdentity => byElement.get(id) ?? id,
    uniqueId: (u: string): string => byUid.get(u.toLowerCase()) ?? u,
    text,
    /** Free text, absent or present. */
    note: <T extends string | null | undefined>(s: T): T =>
      (typeof s === "string" ? text(s) : s) as T,
  };
};

type NativeSystem = RehearsalOutcome["systems"][number];
type AnswerSystem = RehearsalAnswer["systems"][number];

/**
 * The host's `rehearsal.run` answer from the native outcome it kept: every typed ElementId and
 * UniqueId position of a created element in its trial spelling, free text by exact UniqueId, and
 * no region receipt. Section numbers (`criticalPath`, `number`) and connector indexes stay numbers.
 */
export const rehearsalAnswer = (run: string, outcome: RehearsalOutcome): RehearsalAnswer => {
  const heal = outcome.ductHeal;
  const fan = outcome.ductAssignFan;
  const createdByHeal = heal?.groups.flatMap((g) => g.items.flatMap((i) => i.created)) ?? [];
  const { element, uniqueId, text, note } = spelling(run, outcome.createdUniqueIds, createdByHeal);
  const system = (s: NativeSystem): AnswerSystem => ({
    ...s,
    id: element(s.id),
    ...(s.baseEquipmentId != null && { baseEquipmentId: element(s.baseEquipmentId) }),
    sections: s.sections.map((section) => ({
      ...section,
      elementIds: section.elementIds.map(element),
    })),
  });
  return {
    ...outcome,
    reason: note(outcome.reason),
    placementReport: note(outcome.placementReport),
    route: { ...outcome.route, detail: note(outcome.route.detail) },
    restoration: {
      ...outcome.restoration,
      reason: note(outcome.restoration.reason),
      residue: outcome.restoration.residue.map((r) => ({
        ...r,
        elementId: element(r.elementId),
        ...(r.uniqueId != null && { uniqueId: uniqueId(r.uniqueId) }),
        detail: text(r.detail),
      })),
    },
    systems: outcome.systems.map(system),
    region: null,
    createdUniqueIds: outcome.createdUniqueIds
      .filter((u) => u.length > 0)
      .map((u) => trialIdentity(run, u)),
    ductHeal: heal && {
      ...heal,
      groups: heal.groups.map((g) => ({
        ...g,
        reason: note(g.reason),
        systemsBefore: g.systemsBefore.map(system),
        systemsAfter: g.systemsAfter.map(system),
        items: g.items.map((i) => ({
          ...i,
          how: note(i.how),
          reason: note(i.reason),
          check: note(i.check),
          created: i.created.map((id) => trialIdentity(run, id)),
        })),
      })),
    },
    ductAssignFan: fan && {
      ...fan,
      systemId: element(fan.systemId),
      unitId: element(fan.unitId),
      reason: note(fan.reason),
      check: note(fan.check),
      before: fan.before && system(fan.before),
      after: fan.after && system(fan.after),
    },
  };
};

/**
 * Where each Space answer holds a Handle (`Pe.Shared.RevitData/Space`: SliceElement, ProbeHit,
 * CensusTop, SweepSegment.Nearest, SweepObstruction, PointContainmentAnswer.ContainingHandle,
 * CorridorObstacle). A route names its subjects by UniqueId only. A scene is refused before this.
 */
const SPACE_HANDLES: Readonly<Record<string, ReadonlyArray<ReadonlyArray<string>>>> = {
  slice: [["elements", "*", "handle"]],
  probe: [
    ["floor", "handle"],
    ["ceiling", "handle"],
  ],
  census: [["top", "*", "handle"]],
  sweep: [
    ["segments", "*", "nearest"],
    ["obstructions", "*", "handle"],
  ],
  clearance: [
    ["segments", "*", "nearest"],
    ["obstructions", "*", "handle"],
  ],
  containment: [["containingHandle"]],
  corridor: [["obstacles", "*", "handle"]],
  route: [],
};
/** Every answer's evidence names what entered or left its region on rebase (RegionRebaseSubject). */
const REBASE_SUBJECTS = [
  ["evidence", "rebase", "entrants", "*"],
  ["evidence", "rebase", "departures", "*"],
] as const;

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);
/** `value` with `f` applied to the record at `path` (`*` is every array item); else unchanged. */
const at = (
  value: unknown,
  [head, ...rest]: ReadonlyArray<string>,
  f: (record: Record<string, unknown>) => Record<string, unknown>,
): unknown => {
  if (head === undefined) return isRecord(value) ? f(value) : value;
  if (head === "*") return Array.isArray(value) ? value.map((v) => at(v, rest, f)) : value;
  return isRecord(value) && value[head] != null
    ? { ...value, [head]: at(value[head], rest, f) }
    : value;
};
/** Every string in a value by exact created UniqueId; numbers and keys untouched. */
const inText = (value: unknown, text: (s: string) => string): unknown =>
  typeof value === "string"
    ? text(value)
    : Array.isArray(value)
      ? value.map((v) => inText(v, text))
      : isRecord(value)
        ? Object.fromEntries(Object.entries(value).map(([k, v]) => [k, inText(v, text)]))
        : value;

/**
 * A rehearsed Space answer as the host gives it: each Handle's and RegionRebaseSubject's ElementId
 * and UniqueId at its typed position, and every other UniqueId field (subject exclusions,
 * acquisition and coverage rows, omissions, a gap's needed focus) by exact created UniqueId.
 */
const spaceAnswer = (
  run: string,
  createdUniqueIds: ReadonlyArray<string>,
  result: SpaceQueryResult,
): SpaceQueryResult => {
  const { created, element, uniqueId, text } = spelling(run, createdUniqueIds);
  if (!created) return result;
  const identified = (record: Record<string, unknown>) => ({
    ...record,
    ...(typeof record.elementId === "number" && { elementId: element(record.elementId) }),
    ...(typeof record.uniqueId === "string" && { uniqueId: uniqueId(record.uniqueId) }),
  });
  const answer = [...(SPACE_HANDLES[result.kind] ?? []), ...REBASE_SUBJECTS].reduce(
    (inner, path) => at(inner, path, identified),
    result.answer,
  );
  return inText({ ...result, answer }, text) as SpaceQueryResult;
};

/** A rehearsed Space answer for `run`, re-spelled from the run's kept created elements. */
export const rehearsedAnswer = Effect.fn("Rehearsal.answer")(function* (
  run: string,
  result: SpaceQueryResult,
) {
  const kept = yield* (yield* RehearsalOutcomes).get(run);
  // The resolver admitted this run a moment ago; a run row is never deleted.
  if (Option.isNone(kept))
    return yield* new Refused({
      problem: "rehearsal.unknown",
      status: 409,
      message: `Rehearsal ${run} is not kept.`,
    });
  return spaceAnswer(run, kept.value.createdUniqueIds, result);
});

/** The refusal a real write gives a value naming a rehearsal-created element; null for reality. */
export const notReality = (value: unknown): Refused | null => {
  const named = trialIdentityIn(value);
  return named === null
    ? null
    : new Refused({
        problem: "rehearsal.not-reality",
        status: 409,
        message: `'${named}' is an element a rehearsal created; rehearsal elements never address real writes.`,
      });
};
