import { fixtureDocumentKey } from "../../../packages/agent-contracts/tests/document-fixture.ts";
import { z } from "zod";
import { RouteWorkspace, SaveAsOccupied } from "@pe/runtime";
import { address, bindWork, workKey } from "@pe/agent-contracts";
import { stateFixture } from "../../../tests/isolated-home/storage.ts";
import { mkdtempSync } from "../../../tests/isolated-home/storage.ts";
import { afterAll, expect, test, vi } from "vite-plus/test";
import { existsSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileRouteDocumentStore } from "../src/route-document-store.ts";
import { lineageWorkMoves } from "../src/session-inventory.ts";
import { captureWorkTrace } from "./work-trace.ts";
import { Effect, Layer } from "effect";
import { effectTest } from "./effect-test.ts";
import { admittedBuiltinsLayer } from "../src/admitted-builtins.ts";
import { builtinEnrollments } from "../src/builtin-enrollment.ts";

afterAll(captureWorkTrace());

const interleave = vi.hoisted(() => ({
  afterWrite: null as (() => void) | null,
  failRename: false,
  failPublish: null as string | null,
  // Fail the Nth publish of a Save As record file, counting down at each one.
  failRecord: 0,
  // Bytes the store read from disk, by either reader.
  bytesRead: 0,
}));
vi.mock("node:fs", async (load) => {
  const real = await load<typeof import("node:fs")>();
  return {
    ...real,
    readSync: (...args: unknown[]) => {
      const read = (real.readSync as (...args: unknown[]) => number)(...args);
      interleave.bytesRead += read;
      return read;
    },
    readFileSync: (...args: unknown[]) => {
      const bytes = (real.readFileSync as (...args: unknown[]) => Buffer | string)(...args);
      interleave.bytesRead += bytes.length;
      return bytes;
    },
    writeFileSync: (...args: Parameters<typeof real.writeFileSync>) => {
      real.writeFileSync(...args);
      const next = interleave.afterWrite;
      interleave.afterWrite = null;
      next?.();
    },
    renameSync: (...args: Parameters<typeof real.renameSync>) => {
      if (/pending-work-moves?\.json$/.test(String(args[1])) && interleave.failRecord > 0) {
        interleave.failRecord -= 1;
        if (interleave.failRecord === 0) throw new Error("interrupted publication");
      }
      if (interleave.failPublish && String(args[1]).endsWith(interleave.failPublish)) {
        interleave.failPublish = null;
        throw new Error("interrupted publication");
      }
      if (interleave.failRename)
        throw Object.assign(new Error("EBUSY: share locked"), { code: "EBUSY" });
      real.renameSync(...args);
    },
  };
});

async function saveAsFixture(dir: string) {
  const route = "save-as-witness";
  const open = fixtureDocumentKey("revit/before-save");
  const source = bindWork(route, open);
  const destination = bindWork(route, fixtureDocumentKey(address("C:\\Models\\Saved.rvt")));
  const move = {
    id: "save-as#1",
    from: open,
    to: fixtureDocumentKey(address("C:\\Models\\Saved.rvt")),
  };
  const from = { targetKey: workKey(source), route };
  const to = { targetKey: workKey(destination), route };
  const registrations = [
    {
      spec: {
        route,
        title: "Witness",
        description: "Witness",
        schema: z.object({ count: z.number().default(0) }).prefault({}),
      },
    },
  ];
  const store = fileRouteDocumentStore(stateFixture(dir));
  const workspace = new RouteWorkspace({ registrations, store });
  const write = await workspace.apply(
    source,
    route,
    { kind: "human", via: "local" },
    [{ path: ["count"], value: 7 }],
    0,
  );
  expect(write).toMatchObject({ ok: true, revision: 1 });
  return { store, workspace, from, to, destination, registrations, move };
}

test("Save As recovers its only Work journal after interrupted publication", async () => {
  const dir = mkdtempSync(join(tmpdir(), "pe-work-move-recovery-"));
  try {
    const { store, workspace, from, to, move } = await saveAsFixture(dir);
    const prior = await store.getState(from);
    const [sourceFile] = readdirSync(dir);
    interleave.failPublish = sourceFile!;
    await expect(workspace.applyDocumentLineage([move], () => {})).rejects.toThrow(
      "interrupted publication",
    );
    expect(interleave.failPublish).toBeNull();

    const recovered = fileRouteDocumentStore(stateFixture(dir));
    expect((await recovered.listState!()).records).toMatchObject([{ ...to, value: prior }]);
    expect(await recovered.getState(from)).toBeNull();
    expect(await recovered.getState(to)).toEqual(prior);
  } finally {
    interleave.failPublish = null;
    rmSync(dir, { recursive: true, force: true });
  }
});

test.each(["before", "after"] as const)(
  "Save As conserves Work %s the move commit",
  async (point) => {
    const dir = mkdtempSync(join(tmpdir(), "pe-work-move-commit-"));
    try {
      const { store, workspace, from, to, move } = await saveAsFixture(dir);
      const prior = await store.getState(from);
      const destinationFile = createHash("sha256")
        .update(`${to.route}:${to.targetKey}`)
        .digest("hex");
      interleave.failPublish =
        point === "before" ? "pending-work-moves.json" : `${destinationFile}.json`;
      await expect(workspace.applyDocumentLineage([move], () => {})).rejects.toThrow(
        "interrupted publication",
      );

      const recovered = fileRouteDocumentStore(stateFixture(dir));
      const owner = point === "before" ? from : to;
      const absent = point === "before" ? to : from;
      expect(await recovered.getState(owner)).toEqual(prior);
      expect(await recovered.getState(absent)).toBeNull();
      expect((await recovered.listState!()).records).toMatchObject([{ ...owner, value: prior }]);
      // A drained move keeps its landed marker until a shell install settles it.
      const names = readdirSync(dir);
      expect(names.filter((name) => /^landed-[a-f0-9]{64}\.json$/.test(name))).toHaveLength(
        point === "before" ? 0 : 1,
      );
      if (point === "after")
        expect(readFileSync(join(dir, "pending-work-moves.json"), "utf8")).toBe("null");
    } finally {
      interleave.failPublish = null;
      rmSync(dir, { recursive: true, force: true });
    }
  },
);

test("Save As preserves the competing destination writer after observing an empty destination", async () => {
  const dir = mkdtempSync(join(tmpdir(), "pe-work-move-race-"));
  try {
    const { store, from, to, destination, registrations, move } = await saveAsFixture(dir);
    const prior = await store.getState(from);
    expect(await store.getState(to)).toBeNull();
    const competing = { version: 1, schemaVersion: 1, revision: 0, doc: { count: 23 } };
    const writer = fileRouteDocumentStore(stateFixture(dir));
    const workspace = new RouteWorkspace({
      registrations,
      store: {
        ...store,
        moveState: async (request) => {
          const moved = await store.moveState(request);
          expect(moved).toBe(false);
          return moved;
        },
        getState: async (key) => {
          const seen = await store.getState(key);
          if (key.targetKey === to.targetKey && seen == null)
            await writer.setState({ ...to, value: competing });
          return seen;
        },
      },
    });
    await expect(workspace.applyDocumentLineage([move], () => {})).rejects.toThrow("occupied");
    expect(await workspace.read(destination, to.route)).toMatchObject({ doc: { count: 23 } });
    expect(await store.getState(from)).toEqual(prior);
    expect(await store.getState(to)).toEqual(competing);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// "destination": the host dies publishing the second route's destination. "second-record": it dies
// at a second Save As record publish, which only a per-route commit (f40f66ae) ever makes.
test.each(["destination", "second-record"] as const)(
  "a crash between routes during Save As leaves every route moved or none (%s)",
  async (point) => {
    const dir = mkdtempSync(join(tmpdir(), "pe-work-move-routes-"));
    try {
      const { store, move, registrations } = await saveAsFixture(dir);
      const second = "save-as-second";
      const routes = [registrations[0]!.spec.route, second];
      const workspace = new RouteWorkspace({
        registrations: [...registrations, { spec: { ...registrations[0]!.spec, route: second } }],
        store,
      });
      await workspace.apply(
        bindWork(second, move.from),
        second,
        { kind: "human", via: "local" },
        [{ path: ["count"], value: 9 }],
        0,
      );
      const keyOf = (route: string, key: typeof move.from) => ({
        route,
        targetKey: workKey(bindWork(route, key)),
      });
      const before = await Promise.all(
        routes.map((route) => store.getState(keyOf(route, move.from))),
      );
      const lastFile = createHash("sha256")
        .update(`${second}:${keyOf(second, move.to).targetKey}`)
        .digest("hex");
      if (point === "destination") interleave.failPublish = `${lastFile}.json`;
      else interleave.failRecord = 2;
      const applied = workspace.applyDocumentLineage([move], () => {});
      if (point === "destination") await expect(applied).rejects.toThrow("interrupted publication");
      else await applied.catch(() => {});
      const restarted = fileRouteDocumentStore(stateFixture(dir));
      const moved = await Promise.all(
        routes.map((route) => restarted.getState(keyOf(route, move.to))),
      );
      const left = await Promise.all(
        routes.map((route) => restarted.getState(keyOf(route, move.from))),
      );
      expect({ moved, left }).toEqual({ moved: before, left: [null, null] });
    } finally {
      interleave.failPublish = null;
      interleave.failRecord = 0;
      rmSync(dir, { recursive: true, force: true });
    }
  },
);

test("an occupied Save As is held, never blocks Work, and re-evaluates after a Work write", async () => {
  const dir = mkdtempSync(join(tmpdir(), "pe-work-move-held-"));
  try {
    const { store, workspace, destination, from, to, move } = await saveAsFixture(dir);
    await workspace.apply(
      destination,
      to.route,
      { kind: "human", via: "local" },
      [{ path: ["count"], value: 3 }],
      0,
    );
    const lists = vi.spyOn(store, "listState");
    await expect(workspace.applyDocumentLineage([move], () => {})).rejects.toBeInstanceOf(
      SaveAsOccupied,
    );
    await expect(workspace.applyDocumentLineage([move], () => {})).rejects.toThrow("occupied");
    expect(lists).toHaveBeenCalledTimes(1);
    // Unrelated Work keeps landing while the refusal is held.
    await expect(
      workspace.apply(
        destination,
        to.route,
        { kind: "human", via: "local" },
        [{ path: ["count"], value: 4 }],
        1,
      ),
    ).resolves.toMatchObject({ ok: true });
    await expect(workspace.applyDocumentLineage([move], () => {})).rejects.toThrow("occupied");
    expect(lists).toHaveBeenCalledTimes(2);
    expect(await store.getState(from)).toMatchObject({ doc: { count: 7 } });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a round-trip Save As (a→b→a) moves nothing and still installs the shell", async () => {
  const dir = mkdtempSync(join(tmpdir(), "pe-save-as-cycle-"));
  try {
    const { store, workspace, from, to, move } = await saveAsFixture(dir);
    const install = vi.fn();
    await workspace.applyDocumentLineage(
      [move, { id: "save-as#2", from: move.to, to: move.from }],
      install,
    );
    expect(install).toHaveBeenCalledTimes(1);
    expect(await store.getState(from)).toMatchObject({ revision: 1 });
    expect(await store.getState(to)).toBeNull();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("two forward hops send a's Work straight to c", async () => {
  const dir = mkdtempSync(join(tmpdir(), "pe-save-as-chain-"));
  try {
    const { store, workspace, from, to, move } = await saveAsFixture(dir);
    const successor = fixtureDocumentKey(address("C:\\Models\\Third.rvt"));
    const install = vi.fn();
    await workspace.applyDocumentLineage(
      [move, { id: "save-as#2", from: move.to, to: successor }],
      install,
    );
    expect(install).toHaveBeenCalledTimes(1);
    expect(await store.getState(from)).toBeNull();
    expect(await store.getState(to)).toBeNull();
    expect(
      await store.getState({
        route: from.route,
        targetKey: workKey(bindWork(from.route, successor)),
      }),
    ).toMatchObject({ revision: 1 });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a retry after a failed install keeps its own moved Work, a later write at the old key included", async () => {
  const dir = mkdtempSync(join(tmpdir(), "pe-save-as-late-source-"));
  try {
    const { store, workspace, from, to, move } = await saveAsFixture(dir);
    await expect(
      workspace.applyDocumentLineage([move], () => {
        throw Error("cut before shell install");
      }),
    ).rejects.toThrow("cut before shell install");
    const source = bindWork(from.route, move.from);
    await expect(
      workspace.apply(
        source,
        from.route,
        { kind: "human", via: "local" },
        [{ path: ["count"], value: 99 }],
        0,
      ),
    ).resolves.toMatchObject({ ok: true });
    const install = vi.fn();
    await workspace.applyDocumentLineage([move], install);
    expect(install).toHaveBeenCalledTimes(1);
    expect(await store.getState(to)).toMatchObject({ doc: { count: 7 } });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a restart between drain and install keeps the landed move, a later write at the old key included", async () => {
  const dir = mkdtempSync(join(tmpdir(), "pe-save-as-landed-restart-"));
  try {
    const { workspace, from, to, move, registrations } = await saveAsFixture(dir);
    await expect(
      workspace.applyDocumentLineage([move], () => {
        throw Error("host died before shell install");
      }),
    ).rejects.toThrow("host died before shell install");
    // The next boot: a fresh store and workspace over the same state root.
    const store = fileRouteDocumentStore(stateFixture(dir));
    const rebooted = new RouteWorkspace({ registrations, store });
    await expect(
      rebooted.apply(
        bindWork(from.route, move.from),
        from.route,
        { kind: "human", via: "local" },
        [{ path: ["count"], value: 99 }],
        0,
      ),
    ).resolves.toMatchObject({ ok: true });
    const install = vi.fn();
    await rebooted.applyDocumentLineage([move], install);
    expect(install).toHaveBeenCalledTimes(1);
    expect(await store.getState(to)).toMatchObject({ doc: { count: 7 } });
    expect(await store.landedMoves()).toEqual([]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

const cutInstall = () => {
  throw Error("cut before shell install");
};
const third = fixtureDocumentKey(address("C:\\Models\\Third.rvt"));

test("a distinct native lineage naming the same pair never consumes another event's landed record", async () => {
  const dir = mkdtempSync(join(tmpdir(), "pe-save-as-distinct-"));
  try {
    const { store, workspace, from, to, move, registrations } = await saveAsFixture(dir);
    const event = (id: string) => ({
      kind: "save-as" as const,
      lineageId: id,
      seq: 1,
      incarnationId: id,
      fromKey: move.from,
      toKey: move.to,
      fromFence: { incarnationId: id, openId: id, keyEpoch: 0 },
      toFence: { incarnationId: id, openId: id, keyEpoch: 1 },
    });
    await expect(
      workspace.applyDocumentLineage(lineageWorkMoves([event("first")]), cutInstall),
    ).rejects.toThrow("cut");
    const rebooted = new RouteWorkspace({
      registrations,
      store: fileRouteDocumentStore(stateFixture(dir)),
    });
    await rebooted.apply(
      bindWork(from.route, move.from),
      from.route,
      { kind: "human", via: "local" },
      [{ path: ["count"], value: 99 }],
      0,
    );
    const install = vi.fn();
    await expect(
      rebooted.applyDocumentLineage(lineageWorkMoves([event("second")]), install),
    ).rejects.toBeInstanceOf(SaveAsOccupied);
    expect(install).not.toHaveBeenCalled();
    expect(await store.getState(from)).toMatchObject({ doc: { count: 99 } });
    expect(await store.getState(to)).toMatchObject({ doc: { count: 7 } });
    expect(await store.landedMoves()).toEqual(["first#1"]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("an extended retry skips its landed hop and moves the next one against the store as it stands", async () => {
  const dir = mkdtempSync(join(tmpdir(), "pe-save-as-extended-"));
  try {
    const { store, workspace, from, to, move } = await saveAsFixture(dir);
    await expect(workspace.applyDocumentLineage([move], cutInstall)).rejects.toThrow("cut");
    await workspace.apply(
      bindWork(from.route, move.from),
      from.route,
      { kind: "human", via: "local" },
      [{ path: ["count"], value: 99 }],
      0,
    );
    const install = vi.fn();
    await workspace.applyDocumentLineage(
      [move, { id: "save-as#2", from: move.to, to: third }],
      install,
    );
    expect(install).toHaveBeenCalledTimes(1);
    expect(await store.getState(from)).toMatchObject({ doc: { count: 99 } });
    expect(await store.getState(to)).toBeNull();
    expect(
      await store.getState({ route: from.route, targetKey: workKey(bindWork(from.route, third)) }),
    ).toMatchObject({ doc: { count: 7 } });
    expect(await store.landedMoves()).toEqual([]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a mixed-route round trip keeps each route's own conflict and moves nothing", async () => {
  const dir = mkdtempSync(join(tmpdir(), "pe-save-as-mixed-"));
  try {
    const { store, workspace, from, to, move } = await saveAsFixture(dir);
    await store.setState({ ...to, value: { revision: 1, doc: { count: 99 } } });
    const other = "other-witness";
    const otherTo = { route: other, targetKey: workKey(bindWork(other, move.to)) };
    await store.setState({ ...otherTo, value: { revision: 1, doc: { count: 14 } } });
    const install = vi.fn();
    await expect(
      workspace.applyDocumentLineage(
        [move, { id: "save-as#2", from: move.to, to: move.from }],
        install,
      ),
    ).rejects.toMatchObject({ code: "save-as.occupied", routes: [from.route] });
    expect(install).not.toHaveBeenCalled();
    expect(await store.getState(from)).toMatchObject({ doc: { count: 7 } });
    expect(await store.getState(otherTo)).toMatchObject({ doc: { count: 14 } });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a B→C event during an unsettled A→B keeps both landed records", async () => {
  const dir = mkdtempSync(join(tmpdir(), "pe-save-as-two-records-"));
  try {
    const { store, workspace, from, to, move } = await saveAsFixture(dir);
    await expect(workspace.applyDocumentLineage([move], cutInstall)).rejects.toThrow("cut");
    const next = { id: "save-as#2", from: move.to, to: third };
    await expect(workspace.applyDocumentLineage([next], cutInstall)).rejects.toThrow("cut");
    expect([...(await store.landedMoves())].toSorted()).toEqual(["save-as#1", "save-as#2"]);
    const install = vi.fn();
    await workspace.applyDocumentLineage([move], install);
    expect(install).toHaveBeenCalledTimes(1);
    expect(await store.getState(to)).toBeNull();
    expect(
      await store.getState({ route: from.route, targetKey: workKey(bindWork(from.route, third)) }),
    ).toMatchObject({ doc: { count: 7 } });
    expect(await store.landedMoves()).toEqual(["save-as#2"]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a Work move compares the source again before committing", async () => {
  const dir = mkdtempSync(join(tmpdir(), "pe-work-move-source-race-"));
  try {
    const { store, from, to } = await saveAsFixture(dir);
    const expectedSource = await store.getState(from);
    const competing = { revision: 2, doc: { count: 23 } };
    await fileRouteDocumentStore(stateFixture(dir)).setState({ ...from, value: competing });
    expect(
      await store.moveState({
        lineages: ["source-race"],
        moves: [
          {
            route: to.route,
            fromTargetKey: from.targetKey,
            toTargetKey: to.targetKey,
            expectedSource,
          },
        ],
      }),
    ).toBe(false);
    expect(await store.getState(from)).toEqual(competing);
    expect(await store.getState(to)).toBeNull();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("an interrupted shell publish releases Work and can replay the ingest", async () => {
  const dir = mkdtempSync(join(tmpdir(), "pe-lineage-work-fence-"));
  try {
    const { workspace, destination, from, to, store, move } = await saveAsFixture(dir);
    await expect(
      workspace.applyDocumentLineage([move], () => {
        throw Error("interrupted roster commit");
      }),
    ).rejects.toThrow("interrupted roster commit");
    const edit = () =>
      workspace.apply(
        destination,
        to.route,
        { kind: "human", via: "local" },
        [{ path: ["count"], value: 8 }],
        1,
      );
    expect(await store.getState(from)).toBeNull();
    expect(await store.getState(to)).toMatchObject({ revision: 1, doc: { count: 7 } });
    await expect(edit()).resolves.toMatchObject({ ok: true, revision: 2 });
    const publish = vi.fn();
    await workspace.applyDocumentLineage([move], publish);
    expect(publish).toHaveBeenCalledTimes(1);
    expect(await store.getState(to)).toMatchObject({ revision: 2, doc: { count: 8 } });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

effectTest("admitted startup retires old Work when product registration is deferred", () =>
  Effect.gen(function* () {
    const dir = mkdtempSync(join(tmpdir(), "pe-retired-admitted-"));
    yield* Effect.addFinalizer(() =>
      Effect.sync(() => rmSync(dir, { recursive: true, force: true })),
    );
    const store = fileRouteDocumentStore(stateFixture(dir));
    yield* Effect.promise(() =>
      store.setState({ targetKey: "old", route: "ducts", value: { old: true } }),
    );
    // The real host excludes builtins from constructor registration, then admits their captured contract.
    const workspace = new RouteWorkspace({ registrations: [], store });
    yield* Layer.build(
      admittedBuiltinsLayer(
        workspace,
        builtinEnrollments.filter((entry) => entry.routeKey === "duct-systems"),
      ),
    );
    expect(workspace.settingsOwners([bindWork("duct-systems", null)])).toEqual(["ducts"]);
    expect(workspace.settingsOwners([bindWork("ducts", null)])).toEqual([]);
    expect(
      yield* Effect.promise(() => store.getState({ targetKey: "old", route: "ducts" })),
    ).toBeNull();
  }),
);

test("one host serializes Work updates at the same path", async () => {
  const dir = mkdtempSync(join(tmpdir(), "pe-work-writers-"));
  try {
    const first = fileRouteDocumentStore(stateFixture(dir));
    const second = fileRouteDocumentStore(stateFixture(dir));
    const address = { targetKey: "same-work", route: "fans" };
    const value = { author: "first", body: "a".repeat(4096) };
    const next = { author: "second", body: "b".repeat(4096) };
    let competing: PromiseLike<unknown> | undefined;
    interleave.afterWrite = () => {
      competing = expect(second.setState({ ...address, value: next })).rejects.toThrow(
        "Nested state update",
      );
    };
    await first.setState({ ...address, value });
    expect(competing).toBeDefined();
    await competing;
    expect(await first.getState(address)).toEqual(value);
    await second.setState({ ...address, value: next });
    expect(await first.getState(address)).toEqual(next);
    expect(readdirSync(dir)).toHaveLength(1);
  } finally {
    interleave.afterWrite = null;
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a failed Work publish removes its own staging file", async () => {
  const dir = mkdtempSync(join(tmpdir(), "pe-work-failed-"));
  try {
    const store = fileRouteDocumentStore(stateFixture(dir));
    interleave.failRename = true;
    await expect(
      store.setState({ targetKey: "w", route: "fans", value: { a: 1 } }),
    ).rejects.toThrow("EBUSY");
    expect(readdirSync(dir)).toEqual([]);
  } finally {
    interleave.failRename = false;
    rmSync(dir, { recursive: true, force: true });
  }
});

const MIB16 = 16 * 1024 * 1024;
const fileOf = (targetKey: string, route: string) =>
  createHash("sha256").update(`${route}:${targetKey}`).digest("hex") + ".json";
/** A stored Work record of exactly `bytes`, as the store encodes it. */
const exactRecord = (targetKey: string, route: string, bytes: number) => {
  const shell = JSON.stringify({ format: "route-state-record-v2", targetKey, route, value: "" });
  return "x".repeat(bytes - Buffer.byteLength(shell));
};

// Verifier repro (fb7a6124): an exactly 16 MiB record moved to a longer key crossed the limit only
// after the move had committed, and every later read replayed the failing move. Refused up front.
test("a Save As whose destination would cross the limit is refused before it commits", async () => {
  const dir = mkdtempSync(join(tmpdir(), "pe-work-move-limit-"));
  try {
    const store = fileRouteDocumentStore(stateFixture(dir));
    const route = "fans";
    const from = "document:open:fixture";
    const to = "document:file:C:\Models\LongerName.rvt";
    const value = exactRecord(from, route, MIB16);
    await store.setState({ targetKey: from, route, value });
    expect(readFileSync(join(dir, fileOf(from, route))).length).toBe(MIB16);
    expect(
      await store.moveState!({
        lineages: ["save-as#1"],
        moves: [{ route, fromTargetKey: from, toTargetKey: to, expectedSource: value }],
      }),
    ).toBe(false);
    expect(existsSync(join(dir, "pending-work-moves.json"))).toBe(false);
    const fresh = fileRouteDocumentStore(stateFixture(dir));
    expect(await fresh.getState({ targetKey: from, route })).toBe(value);
    expect(await fresh.getState({ targetKey: to, route })).toBeNull();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}, 60_000);

// Verifier repro (fb7a6124): a committed move that cannot land blocked reads of unrelated Work.
test("a committed move that cannot land holds only its own records", async () => {
  const dir = mkdtempSync(join(tmpdir(), "pe-work-move-stuck-"));
  try {
    const store = fileRouteDocumentStore(stateFixture(dir));
    const route = "fans";
    await store.setState({ targetKey: "other", route, value: { note: "unrelated" } });
    await store.setState({ targetKey: "from", route, value: { note: "moving" } });
    // The destination already holds something else, so the journal disagrees with the store.
    await store.setState({ targetKey: "to", route, value: { note: "someone else's" } });
    const destination = { format: "route-state-record-v2", targetKey: "to", route };
    writeFileSync(
      join(dir, "pending-work-moves.json"),
      JSON.stringify({
        lineages: ["save-as#2"],
        moves: [{ fromTargetKey: "from", to: { ...destination, value: { note: "moving" } } }],
      }),
    );
    const fresh = fileRouteDocumentStore(stateFixture(dir));
    expect(await fresh.getState({ targetKey: "other", route })).toEqual({ note: "unrelated" });
    await expect(fresh.getState({ targetKey: "from", route })).rejects.toThrow(/unavailable/);
    await expect(fresh.getState({ targetKey: "to", route })).rejects.toThrow(/unavailable/);
    const listed = await fresh.listState!();
    expect(listed.records).toMatchObject([
      { targetKey: "other", route, value: { note: "unrelated" } },
    ]);
    expect(listed.records).toHaveLength(1);
    expect([...(listed.unreadableFiles ?? [])].sort()).toEqual(
      [fileOf("from", route), fileOf("to", route)].sort(),
    );
    // Nothing writes over the journal or its records while it waits.
    await expect(
      fresh.setState({ targetKey: "from", route, value: { note: "edit" } }),
    ).rejects.toThrow(/unavailable/);
    expect(
      await fresh.moveState!({
        lineages: ["save-as#3"],
        moves: [
          {
            route,
            fromTargetKey: "other",
            toTargetKey: "elsewhere",
            expectedSource: { note: "unrelated" },
          },
        ],
      }),
    ).toBe(false);
    await fresh.setState({ targetKey: "other", route, value: { note: "still writable" } });
    expect(await fresh.getState({ targetKey: "other", route })).toEqual({ note: "still writable" });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// Verifier repro (fb7a6124): three files of 16 MiB + 1 were read whole (50,331,651 bytes) against a
// 32 MiB snapshot budget. Over-limit files are named unreadable without being read; the listing
// stops at the first file the total cannot take.
test("a Work listing reads within its budget and says when it stopped", async () => {
  const dir = mkdtempSync(join(tmpdir(), "pe-work-list-budget-"));
  try {
    const store = fileRouteDocumentStore(stateFixture(dir));
    const oversized = ["a", "b", "c"].map((key) => fileOf(key, "fans"));
    for (const name of oversized) writeFileSync(join(dir, name), Buffer.alloc(MIB16 + 1, 32));
    interleave.bytesRead = 0;
    const listed = await store.listState!();
    expect(interleave.bytesRead).toBeLessThan(1024);
    expect([...(listed.unreadableFiles ?? [])].sort()).toEqual([...oversized].sort());
    expect(listed.truncated).toBe(false);
    for (const name of oversized) rmSync(join(dir, name));
    // Three records of 12 MiB: two fit the 32 MiB total, the third stops the listing.
    for (const key of ["d", "e", "f"])
      await store.setState({
        targetKey: key,
        route: "fans",
        value: exactRecord(key, "fans", 12 * 1024 * 1024),
      });
    interleave.bytesRead = 0;
    const budgeted = await store.listState!();
    expect(budgeted.records).toHaveLength(2);
    expect(budgeted.truncated).toBe(true);
    expect(interleave.bytesRead).toBeLessThanOrEqual(32 * 1024 * 1024);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}, 120_000);

// Verifier repro (fb7a6124): the rejected-value check read and decoded an oversized record whole.
test("a rejected-value check refuses an oversized record without reading it", async () => {
  const dir = mkdtempSync(join(tmpdir(), "pe-work-rejected-limit-"));
  try {
    const store = fileRouteDocumentStore(stateFixture(dir));
    writeFileSync(join(dir, fileOf("big", "fans")), Buffer.alloc(MIB16 + 1, 32));
    interleave.bytesRead = 0;
    await expect(
      store.setState({
        targetKey: "big",
        route: "fans",
        value: null,
        rejected: { value: "anything", reason: "rejected" },
      }),
    ).rejects.toThrow(/unavailable/);
    expect(interleave.bytesRead).toBeLessThan(1024);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}, 60_000);
