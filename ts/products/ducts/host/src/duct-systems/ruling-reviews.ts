import type { RulingReview } from "@pe/ducts-contract/duct-systems/ducts-read";
import { AXES, DUCT_ENDS, ductEnds, endsOf } from "@pe/ducts-domain/ruling-review";
import { endOfSubject, recordedRulings } from "@pe/ducts-domain/rulings";
import type { DuctSnapshot } from "@pe/ducts-domain/types";
import {
  checkReading,
  decisionKey,
  decisionKeyCode,
  standsAsPersons,
  type DecisionsReading,
  type DecisionSubject,
  type InputsCheck,
  type ReadingDeclaration,
  type RecordedStanding,
} from "@pe/host-contracts/agent";
import { checkInputs } from "@pe/host-core/readings";

const near = { unit: "ft", tolerance: 0.004 };
const ductEndsReading: ReadingDeclaration = {
  fields: {
    air: { label: "Air" },
    size: { label: "Size" },
    length: { label: "Length", ...near },
    x: near,
    y: near,
    z: near,
  },
};
type Changes = Extract<InputsCheck, { state: "changed" }>["changes"];
type SnapshotElements = Pick<DuctSnapshot, "nodes" | "segments">;
const cantCheck = (reason: string): InputsCheck => ({ state: "cant-check", reason });
const mergeById = <T extends { id: number }>(base: readonly T[], extra: readonly T[]) => [
  ...new Map([...extra, ...base].map((item) => [item.id, item])).values(),
];

export function rulingReviews(
  snapshot: SnapshotElements,
  reading: DecisionsReading,
  candidates?: SnapshotElements,
): RulingReview[] {
  const ends = ductEnds(snapshot);
  const pool = candidates
    ? ductEnds({
        nodes: mergeById(snapshot.nodes, candidates.nodes),
        segments: mergeById(snapshot.segments, candidates.segments),
      })
    : ends;
  const rulings = recordedRulings(reading);
  const standings = new Map(reading.decisions.map((row) => [decisionKeyCode(row.key), row]));

  let ports: ReturnType<typeof pool.ports> | undefined;
  const endsAt = (recorded: Parameters<typeof checkReading>[1], named: DecisionSubject[]) => {
    const place = Object.fromEntries(
      Object.entries(recorded).filter(([field]) => field === "size" || AXES.includes(field)),
    );
    ports ??= pool.ports();
    return ports.flatMap(({ end, values }) =>
      !named.includes(end) && checkReading(ductEndsReading, place, values).state === "unchanged"
        ? [end]
        : [],
    );
  };

  const rebindTo = (
    { key, contested }: RecordedStanding,
    value: string,
    moved: ReadonlyMap<DecisionSubject, readonly DecisionSubject[]>,
  ): RulingReview["rebind"] => {
    const at = new Map(
      [...moved].flatMap(([from, [to, ...more]]) => (to && !more.length ? [[from, to]] : [])),
    );
    const targets = [...new Set(at.values())];
    if (contested || !moved.size || targets.length < moved.size) return null;
    const next = decisionKey({
      ...key,
      subject: at.get(key.subject) ?? key.subject,
      ...(key.pair && { pair: at.get(key.pair) ?? key.pair }),
    });
    const now = pool.evidence(next);
    const there = standings.get(decisionKeyCode(next));
    const held = rulings.find(({ standing }) => standing === there)?.value ?? null;
    if (!now || there?.contested || (held !== null && held !== value)) return null;
    return {
      key: next,
      to: targets.map((end) => pool.read(end)?.label).join(" and "),
      saw: there?.replaces ?? [],
      held: held !== null,
      now,
    };
  };

  return rulings.flatMap(({ value, standing }): RulingReview[] => {
    const file = standing.inEffect;
    if (!value || file?.decision.kind !== "value") return [];
    const { basis, fingerprints } = file.decision;
    const { key } = standing;
    const review = { ruling: file.sha256, now: ends.evidence(key), rebind: null };
    const named = endsOf(key).map((code) => ({ code, row: ends.read(code) }));
    const rows = new Map(
      named.flatMap(({ code, row }) =>
        row ? [[code, { label: row.label, values: { air: row.air } }]] : [],
      ),
    );
    if (rows.size < named.length)
      return [
        { ...review, check: cantCheck("its element is not in the systems open here, or is gone") },
      ];
    const inputs = checkInputs(
      basis,
      new Map([[DUCT_ENDS, { ok: true, declaration: ductEndsReading, rows }]]),
    );
    const changes: Changes = inputs.state === "changed" ? [...inputs.changes] : [];
    const unread = inputs.state === "cant-check" ? [inputs.reason] : [];
    const moved = new Map<DecisionSubject, DecisionSubject[]>();
    for (const { code, row } of named) {
      const was = Object.fromEntries(
        Object.entries(fingerprints?.[code] ?? {}).map(([field, { tolerance: _, ...held }]) => [
          field,
          held,
        ]),
      );
      const shape = checkReading(ductEndsReading, was, row?.values ?? null);
      if (!fingerprints?.[code]) unread.push("it was recorded without the values it was based on");
      if (shape.state === "cant-check") unread.push(shape.reason);
      if (shape.state !== "changed") continue;
      for (const { field, ...change } of shape.changes)
        changes.push({
          label: row?.label ?? "",
          field: ductEndsReading.fields[field]?.label ?? field,
          ...change,
        });
      if (shape.changes.some(({ field }) => AXES.includes(field)))
        moved.set(code, endsAt(was, endsOf(key)));
    }
    if (changes.length)
      return [
        {
          ...review,
          check: { state: "changed", changes },
          rebind: rebindTo(standing, value, moved),
        },
      ];
    const check: InputsCheck = unread.length
      ? cantCheck([...new Set(unread)].join("; "))
      : { state: "unchanged" };
    return [{ ...review, check }];
  });
}

export function countedJoins(snapshot: Parameters<typeof ductEnds>[0], held: DecisionsReading) {
  const moved = new Set(
    rulingReviews(snapshot, held).flatMap((r) => (r.check.state === "changed" ? [r.ruling] : [])),
  );
  const drop = ({ key, inEffect }: RecordedStanding) =>
    key.ruling === "join" &&
    inEffect?.decision.kind === "value" &&
    inEffect.decision.value === "connect" &&
    moved.has(inEffect.sha256);
  const decisions = held.decisions.filter((r) => !drop(r));
  const note = held.decisions.some((r) => drop(r) && standsAsPersons(r))
    ? "A recorded join stopped counting because an end moved since it was recorded; treat it as joined again or draw it in Revit."
    : undefined;
  return { ...held, decisions, note };
}

export function rebindNeighborIds(
  snapshot: Pick<DuctSnapshot, "nodes" | "segments" | "issues">,
  reading: DecisionsReading,
  reviews: readonly RulingReview[],
): number[] {
  const unresolved = new Set(
    reviews.flatMap(({ ruling, rebind, check }) =>
      !rebind &&
      check.state === "changed" &&
      check.changes.some(({ field }) => AXES.includes(field))
        ? [ruling]
        : [],
    ),
  );
  if (!unresolved.size) return [];
  const elements = [...snapshot.nodes, ...snapshot.segments];
  const present = new Set(elements.map(({ id }) => id));
  const byUid = new Map(elements.map(({ uniqueId, id }) => [uniqueId, id]));
  const moved = new Set(
    reading.decisions.flatMap(({ key, inEffect }) =>
      inEffect && unresolved.has(inEffect.sha256)
        ? endsOf(key).map((code) => byUid.get(endOfSubject(code)?.split(":")[0] ?? ""))
        : [],
    ),
  );
  const external = snapshot.issues
    .flatMap(({ elementId, near }) =>
      moved.has(elementId) && near
        ? [...near.ports.map((p) => p.elementId), ...near.bodies.map((b) => b.segmentId)]
        : [],
    )
    .filter((id) => !present.has(id));
  return [...new Set(external)].sort((a, b) => a - b);
}
