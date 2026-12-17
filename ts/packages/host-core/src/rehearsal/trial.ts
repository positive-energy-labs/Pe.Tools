/**
 * Trial identities (ADR 0075, J9): the one site where an element a rehearsal created leaves the
 * host, and the one refusal real writes give a trial identity. The spelling and its schema are
 * host-contracts' (`trialIdentitySchema`); this module mints, re-spells and recognises it.
 *
 * - In from Revit, once: `spelledOutcome` turns a native outcome into the host's spelling before
 *   anything is stored, so the kept run row and every route that serves it name each created
 *   element as `trial:<run>:<uniqueId>` or `trial:<run>:#<elementId>`. Elements that already
 *   existed keep their real ids: they are real, and comparing against observed answers needs them.
 *   The bare created set is the run row's one private column (`TrialElements`); only a rehearsed
 *   Space answer's re-spelling (`rehearsedAnswer`, the one exit) reads it, and no route serves it.
 * - In: a real write (a journal step, a Work put) carrying a trial identity is refused
 *   `rehearsal.not-reality`. Placement builds additionally bar rehearsal observations as real evidence.
 *
 * The created set is what Revit observed: the outcome's created lists, a heal's `created`, and every
 * `still-present` residue element (by that kind's meaning, the trial made it). A typed position is
 * re-spelled only where the record declares an ElementId or UniqueId (`RehearsalAnswer`; Handle and
 * RegionRebaseSubject in a Space answer), so a section number or connector index stays a number.
 * Free text goes through one text re-spelling: an exact created UniqueId, or an exact word-bounded
 * token equal to a created ElementId. Both sets are exact, so other numbers stay. In an outcome,
 * free text is only the positions `host-answers.ts` classifies so (keys, digests and fences are
 * identity, never touched); a Space answer has no such table, so every string of it is read.
 *
 * Threat model of the bar: it catches an accident, a trial identity copied from an answer into a
 * write, in any encoding the script runner itself reads (inline text, or Pod source bytes with any
 * byte-order mark `ScriptPodSourceNormalizer` honours). A script that deliberately builds an id
 * (concatenation, arithmetic, reading it back from Revit) is out of scope. Revit is the backstop:
 * rolled-back elements are gone, and Revit's reuse of a rolled-back ElementId is owed on Revit.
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
import { hostAnswerFreeText, type OpResponseOf } from "@pe/host-contracts/operation-types";
import { Effect, Option } from "effect";
import { Refused } from "../services.ts";
import type { RehearsalAnswer, RehearsalOutcome, TrialElements } from "./outcome.ts";
import { RehearsalOutcomes } from "./store.ts";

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
 * (`PodCapturedSourceData`: a script bundle's files, a composed source). The SDK binder
 * (Newtonsoft) matches a member name ignoring case, and when one object holds two keys that
 * differ only by case it keeps the last. The bar reads every such key, whatever its case and
 * order, so the one the binder keeps is always read (the bar already refuses a trial identity in
 * any string of a write). Bytes that are not Base64 carry no text Revit would read.
 */
const podSources = (value: object): string[] =>
  Object.entries(value).flatMap(([key, bytes]) => {
    if (key.toUpperCase() !== "BYTESBASE64" || typeof bytes !== "string") return [];
    try {
      return [podSourceText(Uint8Array.from(atob(bytes), (ch) => ch.charCodeAt(0)))];
    } catch {
      return [];
    }
  });

/**
 * The first trial identity anywhere in a value bound for a real write (any string or object key,
 * embedded or whole, in any letter case, and Pod source bytes as the text Revit reads), else null.
 * This is a refusal, not a re-spelling: any text in the spelling is barred, wherever it sits.
 */
const trialIdentityIn = (value: unknown, buildDigests?: Set<string>): string | null => {
  const stack: unknown[] = [value];
  while (stack.length > 0) {
    const next = stack.pop();
    if (typeof next === "string") {
      const hit = CONTAINED.exec(next);
      if (hit) return hit[0];
      // A build can carry JSON inside intentJson, including escaped keys and nested source
      // bytes. Inspect the decoded text too, before any schema can discard an unknown field.
      if (buildDigests) {
        for (const id of next.match(/[a-f0-9]{64}/gi) ?? []) buildDigests.add(id.toLowerCase());
        const text = next.trim();
        if (text.startsWith("{") || text.startsWith("[") || text.startsWith('"')) {
          try {
            stack.push(JSON.parse(text));
          } catch {
            // Plain text already passed the spelling check. Native owns intent syntax.
          }
        } else if (text.length >= 56 && /^[a-zA-Z0-9+/=_\s-]+$/.test(text)) {
          try {
            const bytes = atob(text.replaceAll("-", "+").replaceAll("_", "/"));
            stack.push(podSourceText(Uint8Array.from(bytes, (ch) => ch.charCodeAt(0))));
          } catch {
            // Not encoded source.
          }
        }
      }
    } else if (Array.isArray(next)) {
      for (const item of next) stack.push(item);
    } else if (next !== null && typeof next === "object") {
      if (!buildDigests) stack.push(...podSources(next));
      for (const [key, inner] of Object.entries(next)) stack.push(key, inner);
    }
  }
  return null;
};

const escape = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/**
 * Every element `outcome`'s trial created, as Revit observed it: its created lists, a heal's
 * `created`, and each `still-present` residue element, which by that kind's own meaning the trial
 * created and rollback failed to remove. Never read off a UniqueId's spelling. This is the run's
 * private column (`TrialElements`): the store keeps it, and only the re-spelling here reads it.
 */
const createdBy = (outcome: RehearsalOutcome): TrialElements => {
  const surviving = outcome.restoration.residue.filter((r) => r.kind === "still-present");
  const healed = outcome.ductHeal?.groups.flatMap((g) => g.items.flatMap((i) => i.created)) ?? [];
  return {
    uniqueIds: [
      ...new Set([
        ...outcome.createdUniqueIds,
        ...surviving.flatMap((r) => (r.uniqueId ? [r.uniqueId] : [])),
      ]),
    ].filter((u) => u.length > 0),
    elementIds: [
      ...new Set([
        ...outcome.createdElementIds,
        ...healed,
        ...surviving.flatMap((r) => (r.elementId > 0 ? [r.elementId] : [])),
      ]),
    ],
  };
};

/**
 * One run's created elements, re-spelled at a typed position or in free text. The text pass is
 * one function: an exact created UniqueId (any case), or an exact, word-bounded token equal to a
 * created ElementId. Both sets are typed and exact, so an unrelated number, or digits inside a
 * longer token, stay as written. An identity already in its trial spelling passes through whole,
 * so re-spelling is idempotent.
 */
const spelling = (run: string, created: TrialElements) => {
  const byUid = new Map(created.uniqueIds.map((u) => [u.toLowerCase(), trialIdentity(run, u)]));
  const byElement = new Map(created.elementIds.map((id) => [id, trialIdentity(run, id)] as const));
  const named =
    byUid.size === 0 && byElement.size === 0
      ? null
      : new RegExp(
          [
            `(${TRIAL_IDENTITY_PATTERN})`,
            ...(byUid.size ? [`(${created.uniqueIds.map(escape).join("|")})`] : []),
            ...(byElement.size
              ? [`(?<![\\w.#-])(${created.elementIds.join("|")})(?![\\w-]|\\.\\d)`]
              : []),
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

/** `value` with `text` applied to the string at `path` (`*` is every array item); else unchanged. */
const atText = (
  value: unknown,
  [head, ...rest]: ReadonlyArray<string>,
  text: (s: string) => string,
): unknown => {
  if (head === undefined) return typeof value === "string" ? text(value) : value;
  if (head === "*") return Array.isArray(value) ? value.map((v) => atText(v, rest, text)) : value;
  return isRecord(value) && value[head] != null
    ? { ...value, [head]: atText(value[head], rest, text) }
    : value;
};

type NativeSystem = RehearsalOutcome["systems"][number];
type AnswerSystem = RehearsalAnswer["systems"][number];

/**
 * The native outcome in the host's spelling, once, as it comes in (`ingestRehearsalOutcome` stores
 * only this): every created element at an element-id position in its trial spelling, each
 * free-text position (`hostAnswerFreeText`, generated from the classification in
 * `host-answers.ts`) through the text pass, identity strings untouched, and no region receipt.
 * Section numbers (`criticalPath`, `number`) and connector indexes stay numbers. Beside it, the bare
 * created set: the run's private column.
 */
export const spelledOutcome = (
  outcome: RehearsalOutcome,
): { readonly answer: RehearsalAnswer; readonly created: TrialElements } => {
  const run = outcome.run;
  const created = createdBy(outcome);
  const { element, pair, text } = spelling(run, created);
  const heal = outcome.ductHeal;
  const fan = outcome.ductAssignFan;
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
  const typed: RehearsalAnswer = defined({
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
  const answer = hostAnswerFreeText["rehearsal.run"].reduce<unknown>(
    (inner, path) => atText(inner, path, text),
    typed,
  ) as RehearsalAnswer;
  return { answer, created };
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
  kept: TrialElements,
  result: SpaceQueryResult,
): SpaceQueryResult => {
  const { created, pair, text } = spelling(run, kept);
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

/** A rehearsed Space answer for `run`, re-spelled from the run's private created set. */
export const rehearsedAnswer = Effect.fn("Rehearsal.answer")(function* (
  run: string,
  result: SpaceQueryResult,
) {
  const kept = yield* (yield* RehearsalOutcomes).trialElements(run);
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
export const notReality = (value: unknown, buildDigests?: Set<string>): Refused | null => {
  const named = trialIdentityIn(value, buildDigests);
  return named === null
    ? null
    : new Refused({
        problem: "rehearsal.not-reality",
        status: 409,
        message: `'${named}' is an element a rehearsal created; rehearsal elements never address real writes.`,
      });
};
