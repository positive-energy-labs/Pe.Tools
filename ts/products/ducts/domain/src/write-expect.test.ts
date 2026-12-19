/**
 * The write guard's expectation (raze MAP R4) is built from every read a proposal decided from. A fan's own walk, an
 * accepted-join continuation and a shared-type peer's walk all count; reads that disagree, a store that moved between
 * reads, or a written element no read measured refuse the proposal instead of being papered over by a later read.
 */
import { expect, it } from "vite-plus/test";

import { nodeOf, ductOf, snapshotOf, systemOf } from "./test-snapshot.ts";
import { ductWriteExpect } from "./write-expect.ts";

const state = (n: number) =>
  [1, 2, 3, 4, 5].map((p) => String(n * 10 + p).padStart(12, "0")).join(".");
const opening = {
  key: "doc",
  source: "src",
  fence: { incarnationId: "i", openId: "o", keyEpoch: 1 },
};
const fan = snapshotOf({
  storeState: "absent",
  nodes: [
    nodeOf(100, "equipment", { state: state(100) }),
    nodeOf(2, "fitting", { state: state(2) }),
  ],
  segments: [ductOf(1, { state: state(1) })],
});
const peer = snapshotOf({
  storeState: "absent",
  nodes: [
    nodeOf(200, "equipment", { state: state(200) }),
    nodeOf(4, "terminal", { state: state(4) }),
  ],
  segments: [ductOf(1, { state: state(1) })],
});
const roster = snapshotOf({
  storeState: "absent",
  nodes: [nodeOf(100, "equipment"), nodeOf(200, "equipment")],
  systems: [systemOf(900, { uniqueId: "sys-900", state: state(900) })],
});

it("unions every decision read, peers and systems included, and keeps a roster's unmeasured rows out", () => {
  const expectation = ductWriteExpect([roster, fan, peer], opening, [100, 200, 2]);
  expect(expectation).toEqual({
    document: opening,
    store: "absent",
    targets: [1, 2, 4, 100, 200]
      .map((id) => ({ id, uniqueId: expect.any(String), state: state(id) }))
      .concat([{ id: 900, uniqueId: "sys-900", state: state(900) }]),
  });
});

it("refuses a written element none of the reads measured instead of reading it again", () => {
  // The peer's walk was the only read of unit 200; without it the proposal cannot state what it expects of 200.
  expect(() => ductWriteExpect([roster, fan], opening, [100, 200])).toThrow(
    /writes elements 200 that none of its reads measured/,
  );
});

it("refuses reads that disagree on an element or on the store", () => {
  const moved = snapshotOf({ ...peer, segments: [ductOf(1, { state: state(7) })] });
  expect(() => ductWriteExpect([fan, moved], opening, [100])).toThrow(
    /Elements 1 changed between this proposal's reads/,
  );
  const otherStore = snapshotOf({ ...peer, storeState: "0123456789ab" });
  expect(() => ductWriteExpect([fan, otherStore], opening, [100])).toThrow(
    /store changed between this proposal's reads/,
  );
});

it("refuses a read without a store fingerprint and a proposal with no read", () => {
  expect(() => ductWriteExpect([snapshotOf({ ...fan, storeState: null })], opening, [])).toThrow(
    /carries no store state/,
  );
  expect(() => ductWriteExpect([], opening, [])).toThrow(/made no duct read/);
});

it("states an empty target list for a store-only write over a roster", () =>
  expect(ductWriteExpect([roster], opening, []).targets).toEqual([
    { id: 900, uniqueId: "sys-900", state: state(900) },
  ]));
