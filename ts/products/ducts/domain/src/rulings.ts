import { neutralFansWork } from "@pe/ducts/contract/fans/fans";
import { ductsDesign, stagedValues, type DuctsDesign } from "@pe/ducts/contract/system-work";
import type { DuctsApplyInput } from "@pe/ducts/contract/duct-systems/ducts";
import {
  decisionKey,
  decisionSubject,
  decisionSubjects,
  decisionSubjectSchema,
  type DecisionKey,
} from "@pe/host-contracts/agent/decision-key";
import {
  standsAsPersons,
  type DecisionsReading,
  type RecordedStanding,
} from "@pe/host-contracts/agent/decision";
import { uniqueIdSchema } from "@pe/host-contracts/agent/subject-code";
import { pairKey, subjectKey } from "@pe/ducts/contract/finding-key.neutral";
import type { RoomTerminals } from "@pe/ducts/contract/duct-systems/ducts-read";
import { roomFlows } from "./room-terminals.ts";
import { elementSubject } from "./work-subject.ts";
import type { DuctSnapshot } from "./types.ts";

export type RulingSegment = "assumptions" | "roles";
export type Ruled = "ignore" | "connect" | "fan" | "passive";
export interface RulingDraft {
  segment: RulingSegment;
  key: string;
  to: Ruled | null;
}

const FINDING = /^(.+?):([\w-]+(?::\d+)?)(?:\|([\w-]+(?::\d+)?))?$/;
export const subjectOfEnd = (end: string) => {
  const [uniqueId, port] = end.split(":");
  return decisionSubject({
    keyKind: "UniqueId",
    key: uniqueIdSchema.parse(uniqueId),
    ...(port === undefined ? {} : { sub: { port: Number(port) } }),
  });
};
export const endOfSubject = (code: string) => {
  const decoded = decisionSubjects.decode(code);
  if (!decoded.ok) return null;
  const ref = decoded.value;
  if (ref.keyKind !== "UniqueId" || ref.placement || (ref.sub && !("port" in ref.sub))) return null;
  return ref.sub && "port" in ref.sub ? `${ref.key}:${ref.sub.port}` : ref.key;
};

export function rulingDecision(segment: RulingSegment, key: string): DecisionKey {
  if (segment === "roles")
    return decisionKey({
      product: "ducts",
      cell: segment,
      subject: decisionSubjectSchema.parse(key),
    });
  const [, kind, a, b] = FINDING.exec(key) ?? [];
  if (!kind || !a)
    throw Error(`Finding ${key} names no element, so a ruling on it cannot be recorded`);
  return decisionKey({
    product: "ducts",
    cell: segment,
    ruling: kind.replaceAll(":", "."),
    subject: subjectOfEnd(a),
    ...(b === undefined ? {} : { pair: subjectOfEnd(b) }),
  });
}

export function decidedRuling({ product, cell, ruling, subject, pair }: DecisionKey) {
  if (product !== "ducts") return null;
  const a = endOfSubject(subject);
  if (a === null) return null;
  if (cell === "roles") return { segment: cell, key: elementSubject({ uniqueId: a }) } as const;
  const b = pair && endOfSubject(pair);
  if (cell !== "assumptions" || !ruling || b === null) return null;
  const kind = ruling.replaceAll(".", ":");
  return {
    segment: cell,
    key: b ? pairKey(kind, a, b) : subjectKey(kind, { uniqueId: a }),
  } as const;
}

const ruledValue = (segment: RulingSegment, value: unknown): Ruled | null =>
  (segment === "assumptions" ? ["ignore", "connect"] : ["fan", "passive"]).includes(value as string)
    ? (value as Ruled)
    : null;

export interface RecordedRuling {
  readonly segment: RulingSegment;
  readonly key: string;
  readonly standing: RecordedStanding;
  readonly value: Ruled | null;
}
export const recordedRulings = (
  reading: DecisionsReading | null | undefined,
): readonly RecordedRuling[] =>
  (reading?.decisions ?? []).flatMap((standing) => {
    const at = decidedRuling(standing.key);
    const held = standing.inEffect?.decision;
    return at
      ? [
          {
            ...at,
            standing,
            value: held?.kind === "value" ? ruledValue(at.segment, held.value) : null,
          },
        ]
      : [];
  });

export const rulingsNote = (reading: DecisionsReading | null | undefined) =>
  reading?.problem && reading.problem.code !== "no-folder" ? reading.problem.message : undefined;

export function withRecorded(
  doc: DuctsDesign | null,
  reading: DecisionsReading | null | undefined,
  rooms: readonly RoomTerminals[] = [],
): DuctsDesign {
  const base = doc ?? ductsDesign(null, neutralFansWork);
  const cells = { assumptions: { ...base.assumptions }, roles: { ...base.roles } };
  for (const { segment, key, standing, value } of recordedRulings(reading)) {
    const held = standing.inEffect?.decision;
    if (!value || !held || cells[segment][key]?.edit) continue;
    if (!standsAsPersons(standing)) continue;
    const edit = {
      by: held.proposedBy.kind === "person" ? "human" : "pea",
      ref: `decision:${held.recordedBy} ${held.recordedAt}`,
    } as const;
    if (value === "ignore" || value === "connect")
      cells.assumptions[key] = { edit: { ...edit, value: { kind: "verdict", verdict: value } } };
    else cells.roles[key] = { edit: { ...edit, value: { role: value } } };
  }
  const typed = Object.entries(base.flows).filter(([, { edit, invalid }]) => edit || invalid);
  return { ...base, ...cells, flows: { ...roomFlows(rooms), ...Object.fromEntries(typed) } };
}

export function pendingRulings(
  doc: DuctsDesign | null,
  reading: DecisionsReading | null | undefined,
): RulingDraft[] {
  const recorded = recordedRulings(reading);
  const pending = (segment: RulingSegment, key: string, to: Ruled | null): RulingDraft[] => {
    const at = recorded.find((row) => row.segment === segment && row.key === key);
    return (at?.value ?? null) !== to || (at?.standing.contested && to !== null)
      ? [{ segment, key, to }]
      : [];
  };
  return [
    ...Object.entries(doc?.assumptions ?? {}).flatMap(([key, { edit }]) =>
      edit && (edit.delete || edit.value?.kind === "verdict")
        ? pending(
            "assumptions",
            key,
            edit.value?.kind === "verdict" ? ruledValue("assumptions", edit.value.verdict) : null,
          )
        : [],
    ),
    ...Object.entries(doc?.roles ?? {}).flatMap(([key, { edit }]) =>
      edit?.value ? pending("roles", key, edit.value.role) : [],
    ),
  ].sort((a, b) => a.segment.localeCompare(b.segment) || a.key.localeCompare(b.key));
}

export function rulesRequest(
  design: DuctsDesign,
  snapshot: Pick<DuctSnapshot, "store" | "slots">,
  appliedAt: string,
) {
  const { rules } = stagedValues(design, design);
  const input: DuctsApplyInput = {
    slots: { ...snapshot.slots, requiredEsp: snapshot.slots.requiredEsp ?? "" },
    fittings: [],
    terminals: [],
    components: [],
    equipment: [],
    terminalFlows: [],
    equipmentFlows: [],
    store: { version: 3, workRevision: snapshot.store?.workRevision ?? 0, appliedAt, rules },
  };
  const keys = Object.keys(rules);
  return {
    input,
    cells: keys.map((key) => ["rules", key] as const),
    nothingToWrite: !keys.length,
  };
}
