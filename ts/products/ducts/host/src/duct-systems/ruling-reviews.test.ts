import raw from "@pe/ducts-domain/fixtures/manual-d-20261102.json" with { type: "json" };
import { ductEnds } from "@pe/ducts-domain/ruling-review";
import { rulingDecision } from "@pe/ducts-domain/rulings";
import type { DuctSnapshot } from "@pe/ducts-domain/types";
import { elementSubject } from "@pe/ducts-domain/work-subject";
import {
  decisionKeyCode,
  decisionSchema,
  standing,
  type DecisionFile,
  type DecisionKey,
  type DecisionsReading,
} from "@pe/host-contracts/agent";
import { expect, test } from "vite-plus/test";
import { NEW_HALF, openEnd, portOf, splitDuct } from "../../../domain/src/split.fixture.ts";
import { rebindNeighborIds, rulingReviews } from "./ruling-reviews.ts";

const captured = raw as unknown as DuctSnapshot;
const ENDS = captured.segments.flatMap(({ id, connectors }) =>
  connectors.filter(({ kind }) => kind === "end").map(({ index }) => ({ id, port: index })),
);
const openEndAt = (network: DuctSnapshot, id: number, port: number) =>
  rulingDecision("assumptions", `open-end:${portOf(network, id, port).duct.uniqueId}:${port}`);

let count = 0;
const ruled = (
  key: DecisionKey,
  on: DuctSnapshot | null,
  { value = "ignore", replaces = [] as string[] } = {},
): DecisionFile => ({
  sha256: (++count).toString(16).padStart(64, "0"),
  decision: decisionSchema.parse({
    v: 1,
    kind: "value",
    key,
    label: "open end",
    value,
    why: "",
    recordedBy: "ana@firm",
    recordedAt: "2026-12-24T12:00:00.000Z",
    proposedBy: { kind: "person", key: "ana@firm" },
    replaces,
    ...(on && ductEnds(on).evidence(key)),
  }),
});
const readingOf = (...files: DecisionFile[]): DecisionsReading => ({
  problem: null,
  decisions: [...Map.groupBy(files, ({ decision }) => decisionKeyCode(decision.key)).values()].map(
    (of) => ({ key: of[0]!.decision.key, ...standing(of) }),
  ),
  heard: [],
  unusable: 0,
});
const review = (network: DuctSnapshot, ...files: DecisionFile[]) =>
  rulingReviews(network, readingOf(...files)).find(({ ruling }) => ruling === files[0]!.sha256)!;
const fieldsOf = ({ check }: ReturnType<typeof review>) =>
  check.state === "changed" ? check.changes.map(({ field }) => field) : check;

test("on every open duct end of a captured network, a split offers the other half exactly when the kept half lost the ruled end", () => {
  expect(ENDS.length).toBeGreaterThan(300);
  for (const { id, port } of ENDS) {
    const network = openEnd(captured, id, port);
    const key = openEndAt(network, id, port);
    const file = ruled(key, network);
    expect(review(network, file)).toMatchObject({ check: { state: "unchanged" }, rebind: null });

    const { duct } = portOf(network, id, port);
    if (duct.lengthFt < 0.5) continue;
    const other = duct.connectors.find(({ index, kind }) => index !== port && kind === "end")!;
    for (const renumbered of [false, true]) {
      const split = splitDuct(network, id, { keep: other.index, renumbered });
      const { check, rebind } = review(split, file);
      expect(check.state).toBe("changed");
      expect(rebind).toMatchObject({
        key: openEndAt(split, NEW_HALF, renumbered ? other.index : port),
        held: false,
        saw: [],
      });
      expect(review(split, ruled(rebind!.key, split)).check.state).toBe("unchanged");
    }
    const stayed = review(splitDuct(network, id, { keep: port }), file);
    expect(fieldsOf(stayed)).toEqual(["Length"]);
    expect(stayed.rebind).toBeNull();
  }
});

const { id, port } = ENDS.find(({ id, port }) => {
  const { duct, connector } = portOf(captured, id, port);
  return duct.lengthFt > 4 && connector.point.length === 3;
})!;
const network = openEnd(captured, id, port);
const key = openEndAt(network, id, port);
const file = ruled(key, network);
const { duct } = portOf(network, id, port);
const far = duct.connectors.find(({ index, kind }) => index !== port && kind === "end")!.index;
const split = splitDuct(network, id, { keep: far });
const segments = (change: (segment: DuctSnapshot["segments"][number]) => object | null) => ({
  ...split,
  segments: split.segments.flatMap((segment) => {
    const changed = change(segment);
    return changed ? [{ ...segment, ...changed }] : [];
  }),
});

test("a ruled end that is joined to a neighbour is never offered the neighbour", () => {
  let offered = 0;
  for (const { id, port } of ENDS) {
    const { duct } = portOf(captured, id, port);
    const other = duct.connectors.find(({ index, kind }) => index !== port && kind === "end");
    if (duct.lengthFt < 0.5 || !other) continue;
    const joined = splitDuct(captured, id, { keep: other.index });
    const { check, rebind } = review(joined, ruled(openEndAt(captured, id, port), captured));
    expect(check.state).toBe("changed");
    if (rebind) expect(rebind.key).toEqual(openEndAt(joined, NEW_HALF, port));
    if (rebind) offered++;
  }
  expect(offered).toBeLessThan(ENDS.length);
});

test("no end, a second end, or another size at the old place is flagged and offers nothing", () => {
  const half = split.segments.find((segment) => segment.id === NEW_HALF)!;
  const gone = segments((segment) => (segment === half ? null : {}));
  const twice = {
    ...split,
    segments: [...split.segments, { ...half, id: NEW_HALF + 1, uniqueId: "second-half" }],
  };
  const resized = segments((segment) =>
    segment === half ? { connectors: half.connectors.map((c) => ({ ...c, size: "99x99" })) } : {},
  );
  for (const model of [gone, twice, resized]) {
    const { check, rebind, now } = review(model, file);
    expect(check.state).toBe("changed");
    expect(rebind).toBeNull();
    expect(now).not.toBeNull();
  }
});

test("a ruling already on the other half leaves only the withdrawal; a disagreement or an unlike ruling offers nothing", () => {
  const target = review(split, file).rebind!.key;
  const same = ruled(target, split);
  expect(review(split, file, same).rebind).toMatchObject({ held: true, saw: [same.sha256] });

  const rival = ruled(target, split, { value: "keep" });
  expect(review(split, file, same, rival).rebind).toBeNull();
  expect(review(split, ruled(key, network, { value: "keep" }))).toBeUndefined();
});

test("a pair ruling moves only its split end and keeps the other", () => {
  const other = network.segments.find((segment) => segment.id !== id)!;
  const end = `${other.uniqueId}:${other.connectors[0]!.index}`;
  const pair = rulingDecision("assumptions", `proximity:${duct.uniqueId}:${port}|${end}`);
  expect(review(split, ruled(pair, network)).rebind!.key).toEqual(
    rulingDecision("assumptions", `proximity:new-half:${port}|${end}`),
  );
});

test("a changed input is named, and what was never recorded or cannot be read is can't check", () => {
  const recolored = {
    ...network,
    segments: network.segments.map((segment) =>
      segment.id === id
        ? {
            ...segment,
            connectors: segment.connectors.map((c) => ({ ...c, classification: "ExhaustAir" })),
          }
        : segment,
    ),
  };
  expect(review(recolored, file)).toMatchObject({
    check: { state: "changed", changes: [{ field: "Air", current: { value: "ExhaustAir" } }] },
    rebind: null,
  });
  expect(review(split, ruled(key, null)).check).toEqual({
    state: "cant-check",
    reason: "it was recorded without the values it was based on",
  });
  const unread = { ...network, segments: network.segments.filter((segment) => segment.id !== id) };
  expect(review(unread, file)).toMatchObject({
    check: { state: "cant-check" },
    now: null,
    rebind: null,
  });
  const foreign = ruled(key, network);
  if (foreign.decision.kind === "value")
    foreign.decision.fingerprints = {
      [key.subject]: { ...foreign.decision.fingerprints?.[key.subject], colour: { value: "red" } },
    };
  expect(review(network, foreign).check).toMatchObject({ state: "cant-check" });
});

test("a unit's role is checked against its ports, not its place", () => {
  const unit = network.nodes.find(({ kind, connectors }) => kind === "equipment" && connectors[0])!;
  const role = ruled(rulingDecision("roles", elementSubject(unit)), network, { value: "fan" });
  const change = (over: object) => ({
    ...network,
    nodes: network.nodes.map((node) =>
      node === unit
        ? { ...node, connectors: node.connectors.map((c) => ({ ...c, ...over })) }
        : node,
    ),
  });
  expect(review(change({ point: [0, 0, 0] }), role).check.state).toBe("unchanged");
  expect(fieldsOf(review(change({ size: "6x6" }), role))).toEqual(["Size"]);
});

test("an out-of-snapshot split half passed via candidates resolves rebind without breaking cant-check", () => {
  const half = split.segments.find((segment) => segment.id === NEW_HALF)!;
  const openOnly = {
    ...split,
    segments: split.segments.filter((segment) => segment.id !== NEW_HALF),
  };
  const reading = readingOf(file);
  expect(rulingReviews(openOnly, reading)[0]).toMatchObject({
    check: { state: "changed" },
    rebind: null,
  });

  const targetKey = openEndAt(split, NEW_HALF, port);
  const resolved = rulingReviews(openOnly, reading, {
    nodes: [],
    segments: [half, openOnly.segments[0]!],
  })[0]!;
  expect(resolved.check.state).toBe("changed");
  expect(resolved.rebind).toEqual({
    key: targetKey,
    to: ductEnds(split).read(targetKey.subject)!.label,
    saw: [],
    held: false,
    now: ductEnds(split).evidence(targetKey)!,
  });

  const unread = { ...network, segments: network.segments.filter((segment) => segment.id !== id) };
  expect(rulingReviews(unread, reading, { nodes: [], segments: [duct] })[0]).toMatchObject({
    check: { state: "cant-check" },
    now: null,
    rebind: null,
  });

  const duplicate = { ...half, id: NEW_HALF + 1, uniqueId: "second-half" };
  expect(
    rulingReviews(openOnly, reading, { nodes: [], segments: [half, duplicate] })[0]!.rebind,
  ).toBeNull();

  const other = openOnly.segments.find((segment) => segment.id !== id)!;
  const otherEnd = `${other.uniqueId}:${other.connectors[0]!.index}`;
  const pair = rulingDecision("assumptions", `proximity:${duct.uniqueId}:${port}|${otherEnd}`);
  const pairTarget = rulingDecision("assumptions", `proximity:new-half:${port}|${otherEnd}`);
  expect(
    rulingReviews(openOnly, readingOf(ruled(pair, network)), { nodes: [], segments: [half] })[0]!
      .rebind,
  ).toMatchObject({
    key: pairTarget,
    now: ductEnds(split).evidence(pairTarget),
  });
});

test("rebindNeighborIds collects external near ports and bodies only for unresolved moved rulings", () => {
  const openOnly = {
    ...split,
    segments: split.segments.filter((segment) => segment.id !== NEW_HALF),
  };
  const inSnapshotId = openOnly.segments.find((segment) => segment.id !== id)!.id;
  const withIssues: DuctSnapshot = {
    ...openOnly,
    issues: [
      {
        id: `open-end:${duct.uniqueId}:${port}`,
        kind: "open-end",
        elementId: id,
        connector: port,
        note: "open end",
        near: {
          ports: [
            { elementId: NEW_HALF, connector: 0, gapIn: 0, partnerVacant: true },
            { elementId: inSnapshotId, connector: 0, gapIn: 1, partnerVacant: true },
          ],
          faces: [],
          bodies: [
            { segmentId: NEW_HALF, gapIn: 0 },
            { segmentId: NEW_HALF + 2, gapIn: 2 },
          ],
        },
      },
      {
        id: "open-end:other:0",
        kind: "open-end",
        elementId: inSnapshotId,
        connector: 0,
        note: "unrelated open end",
        near: {
          ports: [{ elementId: NEW_HALF + 9, connector: 0, gapIn: 0, partnerVacant: true }],
          faces: [],
          bodies: [],
        },
      },
    ],
  };
  const reading = readingOf(file);
  const unresolved = rulingReviews(withIssues, reading);
  expect(rebindNeighborIds(withIssues, reading, unresolved)).toEqual([NEW_HALF, NEW_HALF + 2]);

  const resolved = rulingReviews(split, reading);
  expect(rebindNeighborIds(withIssues, reading, resolved)).toEqual([]);

  const stayed = splitDuct(network, id, { keep: port });
  const stayedReviews = rulingReviews(stayed, reading);
  expect(
    rebindNeighborIds({ ...withIssues, segments: stayed.segments }, reading, stayedReviews),
  ).toEqual([]);

  const other = openOnly.segments.find((segment) => segment.id !== id)!;
  const pair = rulingDecision(
    "assumptions",
    `proximity:${duct.uniqueId}:${port}|${other.uniqueId}:${other.connectors[0]!.index}`,
  );
  const pairReading = readingOf(ruled(pair, network));
  const pairReviews = rulingReviews(withIssues, pairReading);
  expect(rebindNeighborIds(withIssues, pairReading, pairReviews)).toEqual([
    NEW_HALF,
    NEW_HALF + 2,
    NEW_HALF + 9,
  ]);
});
