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
 * The created set is what Revit observed: the outcome's created lists, a heal's `created`, and every
 * `still-present` residue element (by that kind's meaning, the trial made it). A typed position is
 * re-spelled only where the record declares an ElementId or UniqueId (`RehearsalAnswer`; Handle and
 * RegionRebaseSubject in a Space answer), so a section number or connector index stays a number.
 * Every string of an answer goes through one text re-spelling: an exact created UniqueId, or an
 * exact word-bounded token equal to a created ElementId. Both sets are exact, so other numbers stay.
 *
 * Threat model of the bar: it catches an accident, a trial identity copied from an answer into a
 * write, in any encoding the script runner itself reads (inline text, or Pod source bytes with any
 * byte-order mark `ScriptPodSourceNormalizer` honours). A script that deliberately builds an id
 * (concatenation, arithmetic, reading it back from Revit) is out of scope. Revit is the backstop:
 * rolled-back elements are gone, and Revit's reuse of a rolled-back ElementId is owed on Revit.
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

/** One UTF-32 code unit stream as text (TextDecoder has no UTF-32). */
const utf32 = (bytes: Uint8Array, littleEndian: boolean) => {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let text = "";
  for (let at = 0; at + 4 <= bytes.byteLength; at += 4) {
    const code = view.getUint32(at, littleEndian);
    text += code <= 0x10ffff ? String.fromCodePoint(code) : "\ufffd";
  }
  return text;
};

/**
 * Pod source bytes as the text Revit reads from them: `ScriptPodSourceNormalizer.Text()` is a
 * `StreamReader` that detects a byte-order mark (UTF-8, UTF-16 LE/BE, UTF-32 LE/BE) and otherwise
 * reads UTF-8, replacing what does not decode. Mirrored here mark for mark, in .NET's order.
 */
const podSourceText = (bytes: Uint8Array): string => {
  const [a, b, c, d] = bytes;
  if (a === 0xfe && b === 0xff) return new TextDecoder("utf-16be").decode(bytes.subarray(2));
  if (a === 0xff && b === 0xfe)
    return c === 0 && d === 0 && bytes.byteLength >= 4
      ? utf32(bytes.subarray(4), true)
      : new TextDecoder("utf-16le").decode(bytes.subarray(2));
  if (a === 0xef && b === 0xbb && c === 0xbf) return new TextDecoder().decode(bytes.subarray(3));
  if (a === 0 && b === 0 && c === 0xfe && d === 0xff) return utf32(bytes.subarray(4), false);
  return new TextDecoder().decode(bytes);
};

/**
 * Pod source a write carries, as text: every `bytesBase64` in a write is a captured Pod source
 * (`PodCapturedSourceData`: a script bundle's files, a composed source). Bytes that are not Base64
 * carry no text Revit would read.
 */
const podSources = (value: object): string[] => {
  const bytes = (value as { readonly bytesBase64?: unknown }).bytesBase64;
  if (typeof bytes !== "string") return [];
  try {
    return [podSourceText(Uint8Array.from(atob(bytes), (ch) => ch.charCodeAt(0)))];
  } catch {
    return [];
  }
};

/**
 * The first trial identity anywhere in a value bound for a real write (any string or object key,
 * embedded or whole, in any letter case, and Pod source bytes as the text Revit reads), else null.
 * This is a refusal, not a re-spelling: any text in the spelling is barred, wherever it sits.
 */
const trialIdentityIn = (value: unknown): string | null => {
  const stack: unknown[] = [value];
  while (stack.length > 0) {
    const next = stack.pop();
    if (typeof next === "string") {
      const hit = CONTAINED.exec(next);
      if (hit) return hit[0];
    } else if (Array.isArray(next)) stack.push(...next);
    else if (next !== null && typeof next === "object") {
      stack.push(...podSources(next));
      for (const [key, inner] of Object.entries(next)) stack.push(key, inner);
    }
  }
  return null;
};

const escape = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** What a kept run or a native outcome says about the elements its trial made. */
interface CreatedEvidence {
  readonly createdUniqueIds: ReadonlyArray<string>;
  readonly createdElementIds: ReadonlyArray<number>;
  readonly restoration: {
    readonly residue: ReadonlyArray<{
      readonly elementId: number;
      readonly uniqueId?: string | null;
      readonly kind: string;
    }>;
  };
}

/**
 * Every element `record`'s trial created, as Revit observed it: its created lists, `more` (a heal's
 * `created`), and each `still-present` residue element, which by that kind's own meaning the trial
 * created and rollback failed to remove. Never read off a UniqueId's spelling.
 */
const createdBy = (record: CreatedEvidence, more: ReadonlyArray<number> = []) => {
  const surviving = record.restoration.residue.filter((r) => r.kind === "still-present");
  return {
    uniqueIds: [
      ...record.createdUniqueIds,
      ...surviving.flatMap((r) => (r.uniqueId ? [r.uniqueId] : [])),
    ],
    elementIds: [
      ...record.createdElementIds,
      ...more,
      ...surviving.flatMap((r) => (r.elementId > 0 ? [r.elementId] : [])),
    ],
  };
};

/**
 * One run's created elements, re-spelled at a typed position or in text. Text is re-spelled by
 * one function for every string of an answer: an exact created UniqueId (any case), or an exact,
 * word-bounded token equal to a created ElementId. Both sets are typed and exact, so an unrelated
 * number, or digits inside a longer token, stay as written. An identity already in its trial
 * spelling passes through whole, so re-spelling is idempotent.
 */
const spelling = (run: string, created: ReturnType<typeof createdBy>) => {
  const uids = [...new Set(created.uniqueIds.filter((u) => u.length > 0))];
  const ids = [...new Set(created.elementIds)];
  const byUid = new Map(uids.map((u) => [u.toLowerCase(), trialIdentity(run, u)]));
  const byElement = new Map(ids.map((id) => [id, trialIdentity(run, id)] as const));
  const named =
    uids.length === 0 && ids.length === 0
      ? null
      : new RegExp(
          [
            `(${TRIAL_IDENTITY_PATTERN})`,
            ...(uids.length ? [`(${uids.map(escape).join("|")})`] : []),
            ...(ids.length ? [`(?<![\\w.#-])(${ids.join("|")})(?![\\w-]|\\.\\d)`] : []),
          ].join("|"),
          "gi",
        );
  const text = (s: string) =>
    named === null
      ? s
      : s.replace(named, (hit, already: string | undefined) =>
          already !== undefined
            ? hit
            : (byUid.get(hit.toLowerCase()) ?? byElement.get(Number(hit)) ?? hit),
        );
  const element = (id: number): number | TrialIdentity => byElement.get(id) ?? id;
  return {
    created: named !== null,
    element,
    /**
     * A record naming one element by both ids: its own UniqueId decides, so a created element's
     * ElementId is re-spelled even when no observed list named that number.
     */
    pair: (elementId: number, uniqueId: string | null | undefined) =>
      uniqueId != null && byUid.has(uniqueId.toLowerCase())
        ? { elementId: trialIdentity(run, elementId), uniqueId: byUid.get(uniqueId.toLowerCase())! }
        : { elementId: element(elementId), uniqueId: uniqueId == null ? uniqueId : text(uniqueId) },
    text,
  };
};

/** An object without its `undefined` members: an answer is JSON, and `/pe/do` checks it as JSON. */
const defined = <T extends object>(o: T): T =>
  Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined)) as T;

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
  const { element, pair, text } = spelling(run, createdBy(outcome, createdByHeal));
  const system = (s: NativeSystem): AnswerSystem =>
    defined({
      ...s,
      id: element(s.id),
      baseEquipmentId: s.baseEquipmentId == null ? s.baseEquipmentId : element(s.baseEquipmentId),
      sections: s.sections.map((section) => ({
        ...section,
        elementIds: section.elementIds.map(element),
      })),
    });
  const typed = defined({
    ...outcome,
    restoration: defined({
      ...outcome.restoration,
      residue: outcome.restoration.residue.map((r) =>
        defined({ ...r, ...pair(r.elementId, r.uniqueId) }),
      ),
    }),
    systems: outcome.systems.map(system),
    region: null,
    createdUniqueIds: outcome.createdUniqueIds
      .filter((u) => u.length > 0)
      .map((u) => trialIdentity(run, u)),
    createdElementIds: outcome.createdElementIds.map((id) => trialIdentity(run, id)),
    ductHeal: heal && {
      ...heal,
      groups: heal.groups.map((g) =>
        defined({
          ...g,
          systemsBefore: g.systemsBefore.map(system),
          systemsAfter: g.systemsAfter.map(system),
          items: g.items.map((i) =>
            defined({ ...i, created: i.created.map((id) => trialIdentity(run, id)) }),
          ),
        }),
      ),
    },
    ductAssignFan:
      fan &&
      defined({
        ...fan,
        systemId: element(fan.systemId),
        unitId: element(fan.unitId),
        before: fan.before && system(fan.before),
        after: fan.after && system(fan.after),
      }),
  });
  // Every string of the answer through the one free-text re-spelling: a reason, a report, a detail
  // or any field added later names a created element only in its trial spelling.
  return inText(typed, text) as RehearsalAnswer;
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
  kept: CreatedEvidence,
  result: SpaceQueryResult,
): SpaceQueryResult => {
  const { created, pair, text } = spelling(run, createdBy(kept));
  if (!created) return result;
  const identified = (record: Record<string, unknown>) =>
    typeof record.elementId === "number"
      ? {
          ...record,
          ...pair(
            record.elementId,
            typeof record.uniqueId === "string" ? record.uniqueId : undefined,
          ),
        }
      : record;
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
  return spaceAnswer(run, kept.value, result);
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
