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

export const trialIdentity = (run: string, element: string | number): TrialIdentity =>
  trialIdentitySchema.parse(
    `trial:${run}:${typeof element === "number" ? `#${element}` : element}`,
  );

const CONTAINED = new RegExp(TRIAL_IDENTITY_PATTERN, "i");

const utf32 = (bytes: Uint8Array, littleEndian: boolean) => {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let text = "";
  for (let at = 0; at + 4 <= bytes.byteLength; at += 4) {
    const code = view.getUint32(at, littleEndian);
    text += code <= 0x10ffff ? String.fromCodePoint(code) : "\ufffd";
  }
  return text;
};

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

const podSources = (value: object): string[] =>
  Object.entries(value).flatMap(([key, bytes]) => {
    if (key.toUpperCase() !== "BYTESBASE64" || typeof bytes !== "string") return [];
    try {
      return [podSourceText(Uint8Array.from(atob(bytes), (ch) => ch.charCodeAt(0)))];
    } catch {
      return [];
    }
  });

const trialIdentityIn = (value: unknown, buildDigests?: Set<string>): string | null => {
  const stack: unknown[] = [value];
  while (stack.length > 0) {
    const next = stack.pop();
    if (typeof next === "string") {
      const hit = CONTAINED.exec(next);
      if (hit) return hit[0];
      if (buildDigests) {
        for (const id of next.match(/[a-f0-9]{64}/gi) ?? []) buildDigests.add(id.toLowerCase());
        const text = next.trim();
        if (text.startsWith("{") || text.startsWith("[") || text.startsWith('"')) {
          try {
            stack.push(JSON.parse(text));
          } catch {}
        } else if (text.length >= 56 && /^[a-zA-Z0-9+/=_\s-]+$/.test(text)) {
          try {
            const bytes = atob(text.replaceAll("-", "+").replaceAll("_", "/"));
            stack.push(podSourceText(Uint8Array.from(bytes, (ch) => ch.charCodeAt(0))));
          } catch {}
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
    pair: (elementId: number, uniqueId: string | null | undefined) =>
      uniqueId != null && byUid.has(uniqueId.toLowerCase())
        ? { elementId: trialIdentity(run, elementId), uniqueId: byUid.get(uniqueId.toLowerCase())! }
        : { elementId: element(elementId), uniqueId: uniqueId == null ? uniqueId : text(uniqueId) },
    text,
  };
};

const defined = <T extends object>(o: T): T =>
  Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined)) as T;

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
const REBASE_SUBJECTS = [
  ["evidence", "rebase", "entrants", "*"],
  ["evidence", "rebase", "departures", "*"],
] as const;

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);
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
const inText = (value: unknown, text: (s: string) => string): unknown =>
  typeof value === "string"
    ? text(value)
    : Array.isArray(value)
      ? value.map((v) => inText(v, text))
      : isRecord(value)
        ? Object.fromEntries(Object.entries(value).map(([k, v]) => [k, inText(v, text)]))
        : value;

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

export const rehearsedAnswer = Effect.fn("Rehearsal.answer")(function* (
  run: string,
  result: SpaceQueryResult,
) {
  const kept = yield* (yield* RehearsalOutcomes).trialElements(run);
  if (Option.isNone(kept))
    return yield* new Refused({
      problem: "rehearsal.unknown",
      status: 409,
      message: `Rehearsal ${run} is not kept.`,
    });
  return spaceAnswer(run, kept.value, result);
});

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
