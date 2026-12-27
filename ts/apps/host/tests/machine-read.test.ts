import { stateTree } from "@pe/host-contracts/node/service-identity";
import type { Refused } from "@pe/host-core";
import { Effect, Fiber } from "effect";
import { TestClock } from "effect/testing";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect } from "vite-plus/test";
import { mkdtempSync } from "../../../tests/isolated-home/storage.ts";
import { openShellState } from "../src/places.ts";
import { readResource } from "../src/reads/desktop-reads.ts";
import { effectTest } from "./effect-test.ts";

const census = { revit: "the census" };
const rosterOf = (sessions: string[]) => ({ documents: [], sessions, lineage: [] });
const start = () => {
  const shell = openShellState(stateTree(mkdtempSync(join(tmpdir(), "pe-machine-read-"))));
  const publish = () =>
    shell.project({
      rows: [],
      delivery: { tray: false, looking: [] },
      Work: { kind: "failure", error: "no Work" },
      Machine: { kind: "success", value: census },
    });
  const source = { shell } as unknown as Parameters<typeof readResource>[1];
  const read = Effect.result(
    readResource({ kind: "machine" }, source) as Effect.Effect<unknown, Refused>,
  );
  return { shell, publish, read };
};
const settled = Effect.promise(() => new Promise((done) => setTimeout(done, 20)));

effectTest("the machine read ends its wait when the census arrives, with no clock moving", () =>
  Effect.gen(function* () {
    const { shell, publish, read } = start();
    for (const sessions of [["first"], ["second"]]) {
      yield* Effect.promise(() => shell.ingest(rosterOf(sessions)));
      const waiting = yield* Effect.forkChild(read, { startImmediately: true });
      yield* settled;
      expect(waiting.pollUnsafe()).toBeUndefined();
      publish();
      expect(yield* Fiber.join(waiting)).toMatchObject({ _tag: "Success", success: census });
      expect(yield* read).toMatchObject({ _tag: "Success", success: census });
    }
  }),
);

effectTest("a failed inventory is answered at once, and a later inventory is awaited again", () =>
  Effect.gen(function* () {
    const { shell, publish, read } = start();
    const waiting = yield* Effect.forkChild(read, { startImmediately: true });
    yield* settled;
    expect(waiting.pollUnsafe()).toBeUndefined();
    shell.failInventory("Could not commit document inventory");
    const failure = {
      problem: "read.resource",
      message: "Could not commit document inventory",
    };
    expect(yield* Fiber.join(waiting)).toMatchObject({ _tag: "Failure", failure });
    expect(yield* read).toMatchObject({ _tag: "Failure", failure });

    yield* Effect.promise(() => shell.ingest(rosterOf(["later"])));
    const again = yield* Effect.forkChild(read, { startImmediately: true });
    yield* settled;
    expect(again.pollUnsafe()).toBeUndefined();
    publish();
    expect(yield* Fiber.join(again)).toMatchObject({ _tag: "Success", success: census });

    shell.failInventory("Could not commit document inventory");
    expect(yield* read).toMatchObject({ _tag: "Success", success: census });
  }),
);

effectTest("a census still on its way after two seconds is answered as unfinished", () =>
  Effect.gen(function* () {
    const { read } = start();
    const waiting = yield* Effect.forkChild(read, { startImmediately: true });
    yield* TestClock.adjust("1999 millis");
    expect(waiting.pollUnsafe()).toBeUndefined();
    yield* TestClock.adjust("1 millis");
    expect(yield* Fiber.join(waiting)).toMatchObject({
      _tag: "Failure",
      failure: { problem: "read.unfinished", message: "Machine has not published" },
    });
  }),
);
