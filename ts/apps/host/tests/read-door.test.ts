import { expect, test } from "vite-plus/test";
import { z } from "zod";
import { contract } from "@pe/host-contracts/agent/handle";
import { feedDep, type FeedDep, type HostFactEntry } from "@pe/host-contracts/agent";
import { body, leaf, leafDeps, type InputPort } from "@pe/host-internal/reads/evaluator";
import { depClock, readDoor } from "../src/reads/door.ts";

const tick = () => new Promise((resolve) => setTimeout(resolve, 0));
const port = (take: InputPort["take"]): InputPort => ({
  evaluation: "door-test",
  origin: { kind: "fixture", name: "door-test" },
  take,
  revision: () => 0,
});
/** One read over one waiting leaf: each take parks until `answer` settles it. */
function parked(name: string) {
  const input = leaf(`${name}-input`, z.null(), z.number(), () => feedDep.machine, false);
  const definition = body(contract(name, { input: z.null(), data: z.number(), uses: [] }), (ctx) =>
    ctx.read(input, null),
  );
  const signals: AbortSignal[] = [];
  const answers: ((value: number) => void)[] = [];
  const waiting = port((_name, _args, _ctx, signal) => {
    signals.push(signal!);
    return new Promise<number>((resolve) => answers.push(resolve));
  });
  return { definition, signals, answers, port: waiting };
}

test("seq is the last fact before evaluation, never one committed while the read runs", async () => {
  let last = 5;
  const { definition, answers, port } = parked("probe.door.seq");
  const door = readDoor({ last: () => last });
  const pending = door("s", definition, null, port, new AbortController().signal);
  await tick();
  last = 6;
  answers[0]!(1);
  const { answer } = await pending;
  // Mutant: read `last()` after evaluate → seq 6, and a reader misses the fact at 6.
  expect(answer).toMatchObject({ value: 1, seq: 5, deps: [feedDep.machine] });
});

test("equal reads share one flight only at the same seq", async () => {
  let last = 1;
  const { definition, signals, answers, port } = parked("probe.door.share");
  const door = readDoor({ last: () => last });
  const signal = new AbortController().signal;
  const first = door("s", definition, null, port, signal);
  const joined = door("s", definition, null, port, signal);
  await tick();
  expect(signals).toHaveLength(1);
  // A fact landed: a later read must not take the older evaluation's answer.
  last = 2;
  const later = door("s", definition, null, port, signal);
  await tick();
  expect(signals).toHaveLength(2);
  answers[0]!(1);
  answers[1]!(2);
  expect((await first).answer).toMatchObject({ value: 1, seq: 1 });
  expect((await joined).answer).toMatchObject({ value: 1, seq: 1 });
  expect((await later).answer).toMatchObject({ value: 2, seq: 2 });
});

test("the evaluation stops when every waiter has gone, and only then", async () => {
  const { definition, signals, port } = parked("probe.door.abort");
  const door = readDoor({ last: () => 0 });
  const [a, b] = [new AbortController(), new AbortController()];
  const first = door("s", definition, null, port, a.signal);
  const second = door("s", definition, null, port, b.signal);
  await tick();
  expect(signals).toHaveLength(1);
  a.abort(Error("gone"));
  await expect(first).rejects.toThrow("gone");
  expect(signals[0]!.aborted).toBe(false);
  b.abort(Error("gone"));
  await expect(second).rejects.toThrow("gone");
  expect(signals[0]!.aborted).toBe(true);
});

test("deps are the sorted unique leaf deps of the trace; an immutable leaf adds none", async () => {
  const moving = leaf("probe-door-moving", z.null(), z.number(), () => [
    feedDep.shell,
    feedDep.inventory,
    feedDep.shell,
  ]);
  const still = leaf("probe-door-still", z.null(), z.number(), "immutable");
  const definition = body(
    contract("probe.door.deps", { input: z.null(), data: z.number(), uses: [] }),
    async (ctx) => (await ctx.read(moving, null)) + (await ctx.read(still, null)),
  );
  const { answer } = await readDoor({ last: () => 0 })(
    "s",
    definition,
    null,
    port(async () => 1),
    new AbortController().signal,
  );
  expect(answer.deps).toEqual([feedDep.inventory, feedDep.shell]);
});

test("a leaf declares one dep: a conflicting re-declaration and an empty dep list refuse", () => {
  const dep = () => feedDep.shell;
  leaf("probe-door-once", z.null(), z.null(), dep);
  expect(() => leaf("probe-door-once", z.null(), z.null(), dep)).not.toThrow();
  expect(() => leaf("probe-door-once", z.null(), z.null(), () => feedDep.machine)).toThrow(
    "already declared with another dep",
  );
  expect(() => leafDeps(() => [], null, "probe-door-empty")).toThrow('declare "immutable"');
  expect(() =>
    // @ts-expect-error a leaf that declares neither dep(args) nor "immutable"
    leaf("probe-door-none", z.null(), z.null(), undefined),
  ).toThrow('declares neither dep(args) nor "immutable"');
});

test("the dep clock moves a leaf's revision and a held read only on a fact naming its dep", () => {
  const listeners: ((entry: HostFactEntry) => void)[] = [];
  const clock = depClock({
    subscribe: (listener) => (listeners.push(listener), () => {}),
  });
  leaf("probe-door-clock", z.null(), z.null(), () => feedDep.inventory);
  const fact = (seq: number, dep: FeedDep) =>
    listeners.forEach((l) =>
      l({ seq, at: new Date(0).toISOString(), event: { kind: "reading", key: "probe", dep } }),
    );
  fact(3, feedDep.machine);
  expect(clock.revision("probe-door-clock", null)).toBe(0);
  expect(clock.moved(1, [feedDep.inventory])).toBe(false);
  fact(4, feedDep.inventory);
  expect(clock.revision("probe-door-clock", null)).toBe(4);
  expect(clock.moved(3, [feedDep.inventory])).toBe(true);
  expect(clock.moved(4, [feedDep.inventory])).toBe(false);
});
