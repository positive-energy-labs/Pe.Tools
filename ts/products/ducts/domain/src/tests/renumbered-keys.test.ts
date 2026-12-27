import { expect, test } from "vite-plus/test";
import raw from "../fixtures/manual-d-20261102.json" with { type: "json" };
import fc4 from "../fans/calc/fixtures/chadds-fc4-extension.json" with { type: "json" };
import { encounterRulings, resolveInputs, type WorkLayer } from "../calc/inputs.ts";
import { editPatches } from "../calc/edits.ts";
import { toCapture } from "../capture.ts";
import { buildCalc } from "../fans/calc/build.ts";
import { ENCOUNTER_KEY } from "../encounter-ruling.ts";
import { healPlan } from "../heal.ts";
import { withHealth } from "../health.fixture.ts";
import {
  inputsFor,
  TEST_FIRM,
  withAssumedVacantUnresolved,
  withFamilyFlipped,
  withPeersRead,
} from "../inputs.fixture.ts";
import { inferJoints } from "../proximity.ts";
import { suggestRoster } from "../roster.ts";
import { survey } from "../survey.ts";
import { grids } from "../tables.fixture.ts";
import type { DuctSnapshot } from "../types.ts";

const ELEMENT_FIELDS = new Set([
  "elementId",
  "segmentId",
  "cappedBy",
  "startId",
  "baseEquipmentId",
  "element",
  "rootIds",
  "loopMembers",
  "candidateIds",
  "criticalPath",
  "elementIds",
]);

function renumbered(snapshot: DuctSnapshot): DuctSnapshot {
  const ids = [...snapshot.nodes, ...snapshot.segments].map((e) => e.id).sort((a, b) => a - b);
  const to = new Map(ids.map((id, i) => [id, ids.at(-1 - i)!]));
  const swap = (id: number) => to.get(id) ?? id;
  const visit = (value: unknown, field = ""): unknown => {
    if (typeof value === "number") return ELEMENT_FIELDS.has(field) ? swap(value) : value;
    if (Array.isArray(value)) return value.map((v) => visit(v, field));
    if (value === null || typeof value !== "object") return value;
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, visit(v, k)]));
  };
  const body = visit(snapshot) as DuctSnapshot;
  for (const e of [...body.nodes, ...body.segments]) e.id = swap(e.id);
  for (const n of body.nodes)
    for (const f of n.facts)
      if (f.key === "mainSegment" && f.value != null) f.value = swap(f.value);
  const least = new Map<string, number>();
  for (const e of [...body.nodes, ...body.segments])
    if (e.groupId) least.set(e.groupId, Math.min(e.id, least.get(e.groupId) ?? Infinity));
  const group = (id: string) => (least.has(id) ? `g${least.get(id)}` : id);
  for (const e of [...body.nodes, ...body.segments]) if (e.groupId) e.groupId = group(e.groupId);
  for (const g of body.groups) g.id = group(g.id);
  for (const c of [...(body.airflowCandidates ?? []), ...(body.fanFlowCandidates ?? [])])
    for (const g of c.groups) g.groupId = group(g.groupId);
  return body;
}

const captures = {
  "manual-d-20261102": withHealth(
    withPeersRead(
      withAssumedVacantUnresolved(withFamilyFlipped(raw as unknown as DuctSnapshot, 14577391)),
    ),
  ),
  "chadds-fc4-extension": withHealth(withAssumedVacantUnresolved(fc4 as unknown as DuctSnapshot), {
    candidateBoxIn: 36,
  }),
};

const surveyKeys = (snapshot: DuctSnapshot) => {
  const s = toCapture(snapshot);
  const plan = healPlan(s);
  return {
    findings: survey(s, null)
      .findings.map((f) => f.id)
      .sort(),
    joins: inferJoints(s, 12)
      .findings.map((f) => f.id)
      .sort(),
    hard: [...plan.hard].map(([key, r]) => [key, [...r.covers].sort()]).sort(),
    covered: [...plan.covered].sort(),
  };
};

const fanKeys = (snapshot: DuctSnapshot) => {
  const s = toCapture(snapshot);
  const r = suggestRoster(s);
  const roster = [...r.fans, ...r.suggestions];
  const uid = new Map([...s.nodes, ...s.segments].map((e) => [e.id, e.uniqueId]));
  return roster
    .map((fan) => {
      const calc = buildCalc({ snapshot: s, fan, roster, grids, inputs: inputsFor(s) });
      return {
        fan: `${uid.get(fan.unitId)}:${fan.portIndex}`,
        issues: calc.issues.map((i) => i.id).sort(),
        assumed: calc.assumed.blockers.map((b) => b.id).sort(),
        encounters: calc.encounters.map(ENCOUNTER_KEY).sort(),
        proposed: calc.fittings.flatMap((f) => (f.proposed ? [f.key] : [])).sort(),
      };
    })
    .sort((a, b) => (a.fan < b.fan ? -1 : 1));
};

test.each(Object.entries(captures))(
  "renumbering every element in %s leaves each finding key unchanged",
  (_, before) => {
    const after = renumbered(before);
    const id = (s: DuctSnapshot, i: number) => s.nodes[i]!.id;
    expect(id(after, 0)).not.toBe(id(before, 0));
    expect(surveyKeys(after)).toEqual(surveyKeys(before));
    expect(fanKeys(after)).toEqual(fanKeys(before));
  },
);

test("the captures hold the finding kinds the keys are made for, and pairs whose numeric order flips", () => {
  const all = Object.values(captures).map(surveyKeys);
  const fans = Object.values(captures).flatMap(fanKeys);
  const keys = [
    ...all.flatMap((k) => [...k.findings, ...k.joins, ...k.hard.map(([key]) => key as string)]),
    ...fans.flatMap((f) => [...f.issues, ...f.assumed, ...f.encounters, ...f.proposed]),
  ];
  const kinds = new Set(keys.map((k) => k.slice(0, k.indexOf(":"))));
  expect([...kinds]).toEqual(
    expect.arrayContaining(["proximity", "open-end", "proposed", "encounter", "backflow"]),
  );
  const s = captures["manual-d-20261102"];
  const ids = new Map([...s.nodes, ...s.segments].map((e) => [e.uniqueId, e.id]));
  const flips = keys.filter((k) => {
    const [a, b] = k
      .slice(k.indexOf(":") + 1)
      .split("|")
      .map((end) => ids.get(end.split(":")[0]!));
    return k.startsWith("proximity:") && a != null && b != null && a > b;
  });
  expect(flips.length).toBeGreaterThan(0);
});

test("a ruling staged before the renumbering lands on the same ends after it", () => {
  const before = captures["manual-d-20261102"];
  const after = renumbered(before);
  const end = { elementId: 8734004, connector: 1 };
  const pair: [string, string] = ["14106988:1", "14122436:1"];
  const mark = { by: "human", ref: "work:test" } as const;
  const assumptions = Object.fromEntries(
    editPatches(
      { joins: [{ pair, verdict: "accept" }], ends: [{ end, verdict: "capped" }] },
      before,
    ).map(({ path, value }) => [path[1], { ...(value as { value: { kind: string } }), ...mark }]),
  );
  const tieIn = ENCOUNTER_KEY({ uniqueId: before.nodes[0]!.uniqueId, connector: 2 });
  const work: WorkLayer = {
    assumptions: {
      ...assumptions,
      [tieIn]: { ...mark, value: { kind: "verdict", verdict: "connect" } },
    },
  };
  const uid = new Map([...after.nodes, ...after.segments].map((e) => [e.id, e.uniqueId]));
  const old = new Map([...before.nodes, ...before.segments].map((e) => [e.id, e.uniqueId]));
  const ends = (handles: readonly string[], of: Map<number, string>) =>
    handles
      .map((h) => {
        const [id, c] = h.split(":");
        return `${of.get(Number(id))}:${c}`;
      })
      .sort();
  const { rulings } = resolveInputs({ snapshot: after, work, firm: TEST_FIRM });
  expect(rulings.joins.map((j) => [ends(j.pair, uid), j.verdict])).toEqual([
    [ends(pair, old), "accept"],
  ]);
  expect(rulings.ends.map((e) => [uid.get(e.end.elementId), e.end.connector])).toEqual([
    [old.get(end.elementId), end.connector],
  ]);
  expect(encounterRulings({ work })).toMatchObject([
    { at: { uniqueId: before.nodes[0]!.uniqueId, connector: 2 }, verdict: "accepted" },
  ]);
  expect(rulings.joins[0]!.pair).not.toEqual(pair);
});
