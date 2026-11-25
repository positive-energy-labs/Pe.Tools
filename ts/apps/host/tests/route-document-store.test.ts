import { fixtureDocumentKey } from "../../../packages/agent-contracts/tests/document-fixture.ts";
import { subjectCode } from "@pe/agent-contracts/subject-ref";
import { z } from "zod";
import { RouteWorkspace, SaveAsOccupied } from "@pe/runtime";
import { address, draftCellSchema, bindWork, workKey } from "@pe/agent-contracts";
import { findingsWork } from "@pe/agent-contracts/slots";
import { stateFixture, stateMachine } from "../../../tests/isolated-home/storage.ts";
import { mkdtempSync } from "../../../tests/isolated-home/storage.ts";
import { afterAll, expect, test, vi } from "vite-plus/test";
import { readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileRouteDocumentStore } from "../src/route-document-store.ts";
import { lineageWorkMoves } from "../src/session-inventory.ts";
import { captureWorkTrace } from "./work-trace.ts";
import { product as ductSystems } from "@pe/duct-systems-contract/product";
import { Effect, Layer } from "effect";
import { effectTest } from "./effect-test.ts";
import { admittedBuiltinsLayer } from "../src/admitted-builtins.ts";
import { builtinEnrollments } from "../src/builtin-enrollment.ts";

afterAll(captureWorkTrace());

const interleave = vi.hoisted(() => ({
  afterWrite: null as (() => void) | null,
  failRename: false,
  failRemove: null as string | null,
  failPublish: null as string | null,
  // Fail the Nth publish of a Save As record file, counting down at each one.
  failRecord: 0,
}));
vi.mock("node:fs", async (load) => {
  const real = await load<typeof import("node:fs")>();
  return {
    ...real,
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
    rmSync: (...args: Parameters<typeof real.rmSync>) => {
      if (args[0] === interleave.failRemove) {
        interleave.failRemove = null;
        throw new Error("interrupted source removal");
      }
      real.rmSync(...args);
    },
  };
});

async function saveAsFixture(dir: string) {
  const route = "save-as-witness";
  const open = { session: "revit", openId: "before-save" };
  const source = bindWork(route, fixtureDocumentKey(open));
  const destination = bindWork(route, fixtureDocumentKey(address("C:\\Models\\Saved.rvt")));
  const move = {
    id: "save-as#1",
    from: fixtureDocumentKey(open),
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

test("Save As recovers its only Work journal after interrupted source removal", async () => {
  const dir = mkdtempSync(join(tmpdir(), "pe-work-move-recovery-"));
  try {
    const { store, workspace, from, to, move } = await saveAsFixture(dir);
    const prior = await store.getState(from);
    const [sourceFile] = readdirSync(dir);
    interleave.failRemove = join(dir, sourceFile!);
    await expect(workspace.applyDocumentLineage([move], () => {})).rejects.toThrow(
      "interrupted source removal",
    );
    expect(interleave.failRemove).toBeNull();

    const recovered = fileRouteDocumentStore(stateFixture(dir));
    expect((await recovered.listState!()).records).toMatchObject([{ ...to, value: prior }]);
    expect(await recovered.getState(from)).toBeNull();
    expect(await recovered.getState(to)).toEqual(prior);
  } finally {
    interleave.failRemove = null;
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
      expect(readdirSync(dir).toSorted()).toEqual(
        point === "before"
          ? [expect.stringMatching(/^[a-f0-9]{64}\.json$/)]
          : [
              expect.stringMatching(/^[a-f0-9]{64}\.json$/),
              expect.stringMatching(/^landed-[a-f0-9]{64}\.json$/),
            ],
      );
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

test("startup retires old ducts Work, preserves exact bytes and emits one notice across restarts", async () => {
  const dir = mkdtempSync(join(tmpdir(), "pe-retired-work-"));
  try {
    const store = fileRouteDocumentStore(stateFixture(dir));
    // The new address's hash cannot find this record. Its value deliberately has no current shape.
    await store.setState({
      targetKey: "old-address",
      route: "ducts",
      value: { old: "keep every byte" },
    });
    await store.setState({
      targetKey: "current-address",
      route: "duct-systems",
      value: { current: true },
    });
    const bytes = readdirSync(dir)
      .map((file) => readFileSync(join(dir, file)))
      .find((bytes) => JSON.parse(bytes.toString()).route === "ducts")!;
    await new RouteWorkspace({ registrations: [{ spec: ductSystems.work }], store }).ready;
    expect(await store.getState({ targetKey: "old-address", route: "ducts" })).toBeNull();
    expect(await store.getState({ targetKey: "current-address", route: "duct-systems" })).toEqual({
      current: true,
    });
    const machine = stateMachine(dir);
    const notices = readFileSync(machine.notices, "utf8");
    expect(notices.trim().split("\n")).toHaveLength(1);
    expect(notices).toContain("retired");
    expect(
      readdirSync(machine.blobs, { recursive: true })
        .map(String)
        .some((file) => {
          try {
            return readFileSync(join(machine.blobs, file)).equals(bytes);
          } catch {
            return false;
          }
        }),
    ).toBe(true);
    await new RouteWorkspace({
      registrations: [{ spec: ductSystems.work }],
      store: fileRouteDocumentStore(stateFixture(dir)),
    }).ready;
    expect(readFileSync(machine.notices, "utf8")).toBe(notices);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("startup keeps an unreadable old Work record instead of deleting it", async () => {
  const dir = mkdtempSync(join(tmpdir(), "pe-retired-unreadable-"));
  try {
    const store = fileRouteDocumentStore(stateFixture(dir));
    await store.setState({ targetKey: "old", route: "ducts", value: { important: true } });
    const path = join(dir, readdirSync(dir)[0]!);
    const bytes = Buffer.from('{"format":"route-state-record-v2","route":"ducts",');
    writeFileSync(path, bytes);
    await new RouteWorkspace({ registrations: [{ spec: ductSystems.work }], store }).ready;
    expect(readFileSync(path)).toEqual(bytes);
    expect(readdirSync(dir)).toHaveLength(1);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("startup keeps retired Work when preservation fails", async () => {
  const dir = mkdtempSync(join(tmpdir(), "pe-retired-kept-"));
  try {
    const store = fileRouteDocumentStore(stateFixture(dir));
    await store.setState({ targetKey: "old", route: "ducts", value: { important: true } });
    const path = join(dir, readdirSync(dir)[0]!);
    const bytes = readFileSync(path);
    writeFileSync(stateMachine(dir).blobs, "blocks preservation");
    await expect(
      new RouteWorkspace({ registrations: [{ spec: ductSystems.work }], store }).ready,
    ).rejects.toMatchObject({ kind: "kept" });
    expect(readFileSync(path)).toEqual(bytes);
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
    expect(readFileSync(stateMachine(dir).notices, "utf8").trim().split("\n")).toHaveLength(1);
  }),
);

test("a clear reports kept when the prior bytes cannot be copied aside", async () => {
  const dir = mkdtempSync(join(tmpdir(), "pe-work-clear-kept-"));
  const store = fileRouteDocumentStore(stateFixture(dir));
  const key = { targetKey: "clear-kept", route: "fans" };
  await store.setState({ ...key, value: { important: "keep me" } });
  writeFileSync(stateMachine(dir).blobs, "blocks the copy");
  await expect(store.setState({ ...key, value: null })).rejects.toMatchObject({ kind: "kept" });
  expect(await store.getState(key)).toEqual({ important: "keep me" });
});

test("two interleaved Work writers publish complete records without sharing staging files", async () => {
  const dir = mkdtempSync(join(tmpdir(), "pe-work-writers-"));
  try {
    const first = fileRouteDocumentStore(stateFixture(dir));
    const second = fileRouteDocumentStore(stateFixture(dir));
    const address = { targetKey: "same-work", route: "fans" };
    const value = { author: "first", body: "a".repeat(4096) };
    let competing: Promise<void> | undefined;
    // Finish another machine's write after the first stages bytes, before its rename.
    interleave.afterWrite = () => {
      competing = second.setState({
        ...address,
        value: { author: "second", body: "b".repeat(4096) },
      });
    };
    const writing = first.setState({ ...address, value });
    expect(competing).toBeDefined();
    await Promise.all([writing, competing]);
    const files = readdirSync(dir);
    expect(files).toHaveLength(1);
    expect(JSON.parse(readFileSync(join(dir, files[0]!), "utf8")).value).toEqual(value);
    expect(await first.getState(address)).toEqual(value);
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

test("untrusted authors set stored Work aside once and retain its exact bytes", async () => {
  for (const by of ["unknown", "person", undefined]) {
    for (const spec of [
      {
        route: "stamp-test",
        title: "Stamp",
        description: "Stamp",
        schema: z.object({ cell: draftCellSchema(z.number()) }),
      },
      findingsWork,
    ]) {
      const dir = mkdtempSync(join(tmpdir(), "pe-stamp-aside-"));
      const store = fileRouteDocumentStore(stateFixture(dir));
      const key = bindWork(spec.route, null);
      const doc =
        spec.route === "findings"
          ? {
              findings: {
                n: {
                  id: "n",
                  kind: "note",
                  subject: subjectCode({ keyKind: "name", key: ["stamp"] }),
                  text: "note",
                  said: { by, at: new Date().toISOString() },
                },
              },
            }
          : { cell: { edit: { value: 1, by } } };
      await store.setState({
        targetKey: workKey(key),
        route: spec.route,
        value: { version: 1, schemaVersion: spec.route === "findings" ? 2 : 1, revision: 1, doc },
      });
      const bytes = readFileSync(join(dir, readdirSync(dir)[0]!));
      const workspace = new RouteWorkspace({ registrations: [{ spec }], store });
      // P-040: retain an invalid cell marker and revision, while setting its original bytes aside.
      const revision = spec.route === "stamp-test" ? 1 : 0;
      const first = await workspace.view(key, spec.route);
      expect(first?.revision ?? 0).toBe(revision);
      expect((await workspace.view(key, spec.route))?.revision ?? 0).toBe(revision);
      if (spec.route === "stamp-test") {
        expect(first?.doc).toMatchObject({ cell: { invalid: expect.any(String) } });
        expect(first?.doc).not.toHaveProperty("cell.edit");
      } else expect(readdirSync(dir)).toEqual([]);
      const machine = stateMachine(dir);
      expect(readFileSync(machine.notices, "utf8").trim().split("\n")).toHaveLength(1);
      const blobs = readdirSync(machine.blobs, { recursive: true }).map(String);
      expect(
        blobs.some((file) => {
          try {
            return readFileSync(join(machine.blobs, file)).equals(bytes);
          } catch {
            return false;
          }
        }),
      ).toBe(true);
    }
  }
});
