/**
 * Trial identities (ADR 0075, J9): the one site where an element a rehearsal created leaves the
 * host, and the one refusal real writes give a trial identity.
 *
 * - Out: every rehearsal answer the host gives (the `rehearsal.run` outcome, a rehearsed
 *   `space.query` answer) names each created element as `trial:<run>:<uniqueId>` or
 *   `trial:<run>:#<elementId>`. Elements that already existed keep their real ids: they are real,
 *   and comparing against observed answers needs them.
 * - In: a real write (a journal step, a Work put) carrying a trial identity is refused
 *   `rehearsal.not-reality`. Rehearsal observation ids are not barred: reads already isolate them.
 *
 * The bare ids stay inside the host (the kept run row needs them to recognise its elements).
 *
 * Why a namespace and not a remembered list of bare ids: Revit may reuse a rolled-back ElementId,
 * and a UniqueId is the episode GUID plus that ElementId, so a remembered bare id could later name a
 * real element (and bar it forever). A namespaced id can never name a real element, and a real
 * write refuses it by its shape alone. The spelling's encoder and decoder share this one module.
 *
 * Portable: no Node module.
 */
import { Effect, Option } from "effect";
import { z } from "zod";
import { Refused } from "../services.ts";
import { RehearsalOutcomes } from "./store.ts";

const UUID = "[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}";
const TRIAL = `trial:${UUID}:(?:#-?[0-9]+|[0-9a-z][0-9a-z-]*)`;

const trialIdentitySchema = z
  .string()
  .regex(new RegExp(`^${TRIAL}$`, "i"))
  .brand<"TrialIdentity">();
type TrialIdentity = z.infer<typeof trialIdentitySchema>;

/** The one spelling of a created element of `run`: its UniqueId, or its ElementId as `#<id>`. */
export const trialIdentity = (run: string, element: string | number): TrialIdentity =>
  trialIdentitySchema.parse(
    `trial:${run}:${typeof element === "number" ? `#${element}` : element}`,
  );

const CONTAINED = new RegExp(TRIAL, "i");

/**
 * The first trial identity anywhere in a value bound for a real write (any string or object key,
 * embedded or whole, in any letter case), else null.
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
/** Keys whose numbers are ElementIds on the rehearsal and Space wires. */
const ELEMENT_KEY = /^(?:id|elementIds?|created|replaced|criticalPath|.+Ids?)$/;
const escape = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** One run's created elements, re-spelled wherever an answer names them (strings, keys, ids). */
export const trialView = (run: string, createdUniqueIds: ReadonlyArray<string>) => {
  const created = [...new Set(createdUniqueIds.filter((u) => u.length > 0))];
  const byUid = new Map(created.map((u) => [u.toLowerCase(), trialIdentity(run, u)]));
  const byElement = new Map(
    created.flatMap((u) => {
      const hex = ELEMENT_SUFFIX.exec(u)?.[1];
      if (hex === undefined) return [];
      const id = Number.parseInt(hex, 16);
      return [[id, trialIdentity(run, id)] as const];
    }),
  );
  const named = created.length === 0 ? null : new RegExp(created.map(escape).join("|"), "gi");
  const text = (s: string) =>
    named === null ? s : s.replace(named, (hit) => byUid.get(hit.toLowerCase()) ?? hit);
  const walk = (value: unknown, elementIds: boolean): unknown => {
    if (typeof value === "string") return text(value);
    if (typeof value === "number") return (elementIds && byElement.get(value)) || value;
    if (Array.isArray(value)) return value.map((v) => walk(v, elementIds));
    if (value === null || typeof value !== "object") return value;
    return Object.fromEntries(
      Object.entries(value).map(([key, inner]) => [text(key), walk(inner, ELEMENT_KEY.test(key))]),
    );
  };
  return (value: unknown): unknown => (created.length === 0 ? value : walk(value, false));
};

/** A rehearsed answer as the host gives it: its run's created elements in their trial spelling. */
export const rehearsedAnswer = Effect.fn("Rehearsal.answer")(function* (
  run: string,
  answer: unknown,
) {
  const kept = yield* (yield* RehearsalOutcomes).get(run);
  // The resolver admitted this run a moment ago; a run row is never deleted.
  if (Option.isNone(kept))
    return yield* new Refused({
      problem: "rehearsal.unknown",
      status: 409,
      message: `Rehearsal ${run} is not kept.`,
    });
  return trialView(run, kept.value.createdUniqueIds)(answer);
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
