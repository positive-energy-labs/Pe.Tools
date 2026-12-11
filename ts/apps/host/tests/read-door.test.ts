import { expect, test } from "vite-plus/test";
import { z } from "zod";
import { contract } from "@pe/host-contracts/agent/handle";
import {
  feedDep,
  type DocumentActTarget,
  type FeedDep,
  type HostFactEntry,
} from "@pe/host-contracts/agent";
import {
  fixtureDocumentKey,
  fixtureFence,
} from "../../../packages/host-contracts/tests/agent/document-fixture.ts";
import { InvalidRead } from "@pe/host-internal/read-errors";
import {
  body,
  leaf,
  leafDeps,
  nativeRead,
  type InputPort,
} from "@pe/host-internal/reads/evaluator";
import { hostMarks } from "../src/document-marks.ts";
import { settle, unavailableFieldOptions } from "./effect-test.ts";
import { depClock, readDoor, type ReadLane } from "../src/reads/door.ts";
import { inputPort } from "../src/reads/inputs.ts";

const tick = () => new Promise((resolve) => setTimeout(resolve, 0));
const port = (take: InputPort["take"], revision: InputPort["revision"] = () => 0): InputPort => ({
  evaluation: "door-test",
  origin: { kind: "fixture", name: "door-test" },
  take,
  revision,
});
const lane =
  (inputs: InputPort): ReadLane =>
  async () => ({ port: inputs });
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
  return { definition, signals, answers, lane: lane(waiting) };
}

test("seq is the last fact before evaluation, never one committed while the read runs", async () => {
  let last = 5;
  const { definition, answers, lane } = parked("probe.door.seq");
  const door = readDoor({ last: () => last });
  const pending = door("s", definition, null, lane, new AbortController().signal);
  await tick();
  last = 6;
  answers[0]!(1);
  const { answer } = await pending;
  // Mutant: read `last()` after evaluate → seq 6, and a reader misses the fact at 6.
  expect(answer).toMatchObject({ value: 1, seq: 5, deps: [feedDep.machine] });
});

test("equal reads share one flight only at the same seq", async () => {
  let last = 1;
  const { definition, signals, answers, lane } = parked("probe.door.share");
  const door = readDoor({ last: () => last });
  const signal = new AbortController().signal;
  const first = door("s", definition, null, lane, signal);
  const joined = door("s", definition, null, lane, signal);
  await tick();
  expect(signals).toHaveLength(1);
  // A fact landed: a later read must not take the older evaluation's answer.
  last = 2;
  const later = door("s", definition, null, lane, signal);
  await tick();
  expect(signals).toHaveLength(2);
  answers[0]!(1);
  answers[1]!(2);
  expect((await first).answer).toMatchObject({ value: 1, seq: 1 });
  expect((await joined).answer).toMatchObject({ value: 1, seq: 1 });
  expect((await later).answer).toMatchObject({ value: 2, seq: 2 });
});

test("the evaluation stops when every waiter has gone, and only then", async () => {
  const { definition, signals, lane } = parked("probe.door.abort");
  const door = readDoor({ last: () => 0 });
  const [a, b] = [new AbortController(), new AbortController()];
  const first = door("s", definition, null, lane, a.signal);
  const second = door("s", definition, null, lane, b.signal);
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
    lane(port(async () => 1)),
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

test("the dep clock reads a seq it has forgotten past as moved", () => {
  const listeners: ((entry: HostFactEntry) => void)[] = [];
  const clock = depClock({ subscribe: (listener) => (listeners.push(listener), () => {}) });
  const fact = (seq: number, dep: FeedDep) =>
    listeners.forEach((l) =>
      l({ seq, at: new Date(0).toISOString(), event: { kind: "reading", key: "probe", dep } }),
    );
  fact(1, feedDep.inventory);
  // 4,096 later deps push `inventory` (moved at 1) out of the clock.
  for (let seq = 2; seq <= 4097; seq++) fact(seq, feedDep.work(`probe-${seq}`));
  // Mutant: forget the floor → `inventory` reads unmoved and a reader at 0 stays current.
  expect(clock.moved(0, [feedDep.inventory])).toBe(true);
  expect(clock.moved(1, [feedDep.inventory])).toBe(false);
  expect(clock.moved(1, [feedDep.shell])).toBe(false);
});

test("a shared evaluation opens its own inputs, keeps them past the waiter that started it, and closes them once", async () => {
  const { definition, answers } = parked("probe.door.lane");
  const opened: string[] = [];
  let closed = 0;
  // Each lane is the inputs one evaluation opens; a taking after its close refuses, as a closed
  // input context does.
  const own =
    (who: string): ReadLane =>
    async () => {
      opened.push(who);
      return {
        port: port(() =>
          closed
            ? Promise.reject(Error("closed"))
            : new Promise<number>((resolve) => answers.push(resolve)),
        ),
        close: async () => void closed++,
      };
    };
  const door = readDoor({ last: () => 0 });
  const [a, b] = [new AbortController(), new AbortController()];
  const first = door("s", definition, null, own("first"), a.signal);
  const second = door("s", definition, null, own("second"), b.signal);
  await tick();
  expect(opened).toEqual(["first"]);
  a.abort(Error("left"));
  await expect(first).rejects.toThrow("left");
  // Mutant: close the inputs with the waiter that opened them → the joined read refuses.
  expect(closed).toBe(0);
  answers[0]!(7);
  expect((await second).answer).toMatchObject({ value: 7 });
  expect(closed).toBe(1);
});

/** A read over one leaf whose revision moves while it is taken, `races` times. */
function racing(name: string, dep: FeedDep, races: number) {
  const input = leaf(`${name}-input`, z.null(), z.number(), () => dep, false);
  const definition = body(contract(name, { input: z.null(), data: z.number(), uses: [] }), (ctx) =>
    ctx.read(input, null),
  );
  let revision = 0,
    takes = 0;
  const inputs = port(
    async () => {
      if (takes++ < races) revision++;
      return takes;
    },
    () => revision,
  );
  return { definition, lane: lane(inputs), takes: () => takes };
}

test("an input that moves while it is taken re-reads, and past the retries refuses with the seq and deps it took", async () => {
  const signal = new AbortController().signal;
  const settles = racing("probe.door.settles", feedDep.inventory, 1);
  // Mutant M27 (no in-flight revision fence): the first take answers 1, the stale input.
  const { answer } = await readDoor({ last: () => 3 })(
    "s",
    settles.definition,
    null,
    settles.lane,
    signal,
  );
  expect(answer).toMatchObject({ value: 2, seq: 3, deps: [feedDep.inventory] });
  const refuses = racing("probe.door.refuses", feedDep.inventory, Infinity);
  const refusal = await readDoor({ last: () => 3 })(
    "s",
    refuses.definition,
    null,
    refuses.lane,
    signal,
  ).catch((error: unknown) => error);
  expect(refusal).toBeInstanceOf(InvalidRead);
  expect(refusal).toMatchObject({
    status: 409,
    problem: "read.refresh-needed",
    read: { seq: 3, deps: [feedDep.inventory] },
  });
  expect(refuses.takes()).toBe(3);
});

test("only a raced machine input asks the Machine for its retry fact", async () => {
  const signal = new AbortController().signal;
  for (const [dep, asked] of [
    [feedDep.machine, 1],
    [feedDep.inventory, 0],
  ] as const) {
    let raced = 0;
    const read = racing(`probe.door.raced-${dep}`, dep, Infinity);
    await expect(
      readDoor({ last: () => 0, raced: () => raced++ })(
        "s",
        read.definition,
        null,
        read.lane,
        signal,
      ),
    ).rejects.toMatchObject({ problem: "read.refresh-needed" });
    // Mutant M26 (no `raced()` on a refusal): a machine race waits for a fact nothing publishes.
    expect(raced, dep).toBe(asked);
  }
});

/** A source this read never takes: any use of it fails the test. */
const untaken = <T extends object>(): T =>
  new Proxy<T>(Object.create(null), {
    get: (_target, name) => {
      throw Error(`The read took '${String(name)}'`);
    },
  });

test("a read retried across a reopen names the opening its answering run confirmed", async () => {
  const model = fixtureDocumentKey("C:/models/door.rvt");
  const act = (openId: string): DocumentActTarget => ({
    key: model,
    fence: fixtureFence({ openId }),
  });
  let revision = 0;
  const openings = [act("first"), act("reopened")];
  const refuse = () => Promise.reject(Error("not a source this read takes"));
  const inputs = inputPort({
    source: {
      workKey: refuse,
      resource: refuse,
      file: refuse,
      // The first run's reply confirms the first opening, and the document reopens under it.
      call: async (_key, _request, _target, _version, _role, _signal, _demand, _label, opened) => {
        const opening = openings.shift()!;
        if (openings.length) revision++;
        opened?.(opening);
        return Response.json(unavailableFieldOptions);
      },
    },
    workspace: untaken(),
    marks: hostMarks({
      observedSince: 1,
      changedAt: () => null,
      generation: () => 0,
      subscribe: () => () => {},
    }),
    run: settle,
    evaluation: "door-test",
    origin: () => ({ kind: "live", capturing: false }),
    revision: (name) => (name === "native" ? revision : 0),
  });
  const { answer } = await readDoor({ last: () => 1 })(
    "s",
    nativeRead("revit.catalog.field-options"),
    { target: { kind: "document", key: model }, request: { key: "parameter-identities" } },
    async () => ({ port: inputs }),
    new AbortController().signal,
  );
  expect(openings).toEqual([]);
  // Mutant: keep one opening across attempts → the two disagree and `ranOn` names no document.
  expect(answer.ranOn).toEqual({ kind: "live", capturing: false, document: act("reopened") });
});
