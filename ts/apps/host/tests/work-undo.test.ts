import {
  bindFile,
  bindWork,
  documentKeySchema,
  personKeySchema,
  draftCellSchema,
  type Caller,
  settingsRouteState,
  type StepRef,
  type WorkKey,
  workTimelineSchema,
  type RouteStatePatch,
} from "@pe/host-contracts/agent";
import { createHomeWriteTimelineSource, writeSettingTier } from "../src/tiered-settings.ts";
import { chmodSync, mkdirSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { commands } from "@pe/product-catalog/actions";
import { createRouteRegistrations } from "../src/catalog/routes.ts";
import { settingsFileBytes, settingsFileExecutors } from "../src/settings-file-work.ts";
import { closeSharedPeDb } from "@pe/host-internal/sqlite";
import { hostTimeline, withTimelineCaller } from "../src/reads/work-timeline.ts";
import { FeedDepsNoopLayer } from "@pe/host-core/reads";
import {
  ActionJournal,
  identify,
  PrincipalVerifier,
  Refused,
  defineCommand,
  type AttemptOutcome,
  RevitFleet,
  valueHashOf,
  workAuthor,
  WorkRead,
  WorkWrite,
  WorkRoutes,
  RunRegistry,
  writer,
  type Writer,
} from "@pe/host-core";
import { RouteWorkspace } from "@pe/runtime";
import { Context, Effect, Exit, Layer, Scope } from "effect";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { expect, test } from "vite-plus/test";
import { z } from "zod";
import { mkdtempSync } from "../../../tests/isolated-home/storage.ts";
import { desktopHostLayer } from "../src/compose.ts";
import { resolveDesktopHostConfig } from "../src/desktop-config.ts";
import type { T3PluginAuthResult } from "../src/local/plugin-types.ts";
import { desktopPrincipalVerifierLayer } from "../src/local/principal-verifier.ts";
import { settle } from "./effect-test.ts";

const key = bindWork("design", documentKeySchema.parse("undo-test"));
const schema = z.object({
  units: z.string().default("mm"),
  rows: z.record(z.string(), z.record(z.string(), draftCellSchema(z.number()))).default({}),
  values: z.record(z.string(), z.json()).default({}),
});
const person = { kind: "human", via: "local" } as const;
const other = { ...person, person: personKeySchema.parse("other") };
const cell = (name: string, value: number): RouteStatePatch => ({
  path: ["rows", "a", name, "edit"],
  value: { value },
});
const folder = () => mkdtempSync(join(tmpdir(), "pe-undo-"));
let revit = async (): Promise<AttemptOutcome> => ({ kind: "succeeded", result: null });
async function open(dir = folder()) {
  const scope = Scope.makeUnsafe();
  const ctx = await settle(
    Layer.buildWithScope(
      desktopHostLayer(resolveDesktopHostConfig(), {
        ports: {
          authorityDb: { path: join(dir, "pe.db") },
          cacheDb: { path: join(dir, "cache.db") },
          blobs: { rootDir: join(dir, "blobs") },
          contributions: {
            steps: [
              {
                kind: "model",
                dispatch: () => Effect.promise(() => revit()),
                opState: () => Effect.promise(() => revit()),
                cancel: () => Effect.void,
              },
            ],
          },
        },
      }),
      scope,
    ),
  );
  const workWrite = Context.get(ctx, WorkWrite);
  const runs = Context.get(ctx, RunRegistry);
  const ws = new RouteWorkspace({
    registrations: [
      {
        spec: {
          route: key.route,
          title: "Design",
          description: "Design",
          scopeKind: "document",
          schema,
        },
      },
    ],
    workRead: Context.get(ctx, WorkRead),
    workWrite,
    workRoutes: Context.get(ctx, WorkRoutes),
    run: settle,
  });
  const mint = async (caller: Caller) => {
    const run =
      caller.kind === "pea"
        ? caller.run
        : caller.kind === "page" && caller.initiator.kind === "pea"
          ? caller.initiator.run
          : undefined;
    if (run) await settle(runs.open(run, [], false));
    return settle(
      writer({ caller, readOnly: false, requestId: crypto.randomUUID() }).pipe(Effect.provide(ctx)),
    );
  };
  const view = async () => (await ws.view(key, key.route))!;
  const put = async (by: Writer, patches: RouteStatePatch[], press = "same", asked?: true) => {
    const result = await ws.write(key, key.route, by, {
      kind: "apply",
      press,
      asked,
      patches,
      expectedRevision: (await view()).revision,
    });
    if (!result.ok) throw Error(JSON.stringify(result));
    return result;
  };
  const timeline = hostTimeline(ws, async () => []);
  const read = async (by: Writer) =>
    workTimelineSchema.parse(
      await timeline.read(timeline.members({ works: [key] }), workAuthor(by.caller)!.key),
    );
  const step = (by: Writer, direction: "undo" | "redo", expected: StepRef) =>
    timeline.step({ works: [key], direction, expected }, by);
  const close = async () => {
    await settle(Scope.close(scope, Exit.void));
    closeSharedPeDb(join(dir, "pe.db"));
  };
  return { ws, workWrite, mint, view, put, close, read, step, timeline, runs, ctx };
}

test("first edit undoes to valid defaults and another writer's sibling survives", async () => {
  const h = await open();
  try {
    const me = await h.mint(person);
    const first = await h.put(me, [cell("left", 1)]);
    await h.put(await h.mint(other), [cell("right", 2)]);
    expect(first.write.inverse).toEqual([{ path: ["rows", "a", "left", "edit"] }]);
    const foreign = await settle(Effect.result(h.workWrite.undo(key, me, { restoreOf: 2 })));
    expect(foreign._tag).toBe("Failure");
    expect((await h.view()).revision).toBe(2);
    const result = await settle(h.workWrite.undo(key, me));
    expect(result.doc).toEqual({
      units: "mm",
      values: {},
      rows: { a: { right: { edit: expect.objectContaining({ value: 2 }) } } },
    });
  } finally {
    await h.close();
  }
});
test("null is a real edit, deletion removes a key, a no-op keeps its acknowledgment", async () => {
  const h = await open();
  try {
    const me = await h.mint(person);
    await h.put(me, [cell("left", 1)]);
    const path = ["values", "key"];
    const written = await h.put(me, [{ path, value: null }]);
    expect(written.revision).toBe(2);
    expect((await h.put(me, [{ path, value: null }])).write).toEqual(written.write);
    expect((await h.put(me, [{ path }], "remove")).write.inverse).toEqual([{ path, value: null }]);
    expect(await h.step(me, "undo", (await h.read(me)).undo!)).toMatchObject({
      ok: true,
      doc: { values: { key: null } },
    });
    expect(await h.step(me, "redo", (await h.read(me)).redo!)).toMatchObject({ ok: true });
    expect(schema.parse((await h.view()).doc).values).not.toHaveProperty("key");
  } finally {
    await h.close();
  }
});

const thread = (thread: string, turn: string) =>
  ({ kind: "pea", thread, context: "private-" + turn, run: { thread, turn } }) as const;
const pairings = ["a".repeat(64), "b".repeat(64)];
const paired = (pairingId?: string) =>
  ({ kind: "authenticated", role: "owner", sessionKind: "dpop-access-token", pairingId }) as const;
const verified = (result: T3PluginAuthResult) =>
  PrincipalVerifier.pipe(
    Effect.flatMap((verifier) => verifier.verify(new Request("https://host.invalid/"), "tailnet")),
    Effect.flatMap((proof) => identify(proof, crypto.randomUUID(), "tailnet")),
    Effect.provide(desktopPrincipalVerifierLayer({ authenticateRequest: async () => result })),
  );

test("only verified DPoP pairings supply a device, without changing client or guest access", async () => {
  const h = await open();
  try {
    const resolve = (result: T3PluginAuthResult) =>
      settle(verified(result).pipe(Effect.provide(h.ctx)));
    const owner = paired(pairings[0]);
    expect((await resolve({ ...owner, sessionKind: "desktop" })).caller).not.toHaveProperty(
      "device",
    );
    for (const id of [
      undefined,
      "A".repeat(64),
      "g".repeat(64),
      "a".repeat(63),
      "a".repeat(65),
      crypto.randomUUID(),
    ])
      await expect(resolve(paired(id))).rejects.toMatchObject({ problem: "auth.rejected" });
    for (const result of [owner, paired()]) {
      const client = await resolve({ ...result, role: "client" });
      await expect(settle(writer(client).pipe(Effect.provide(h.ctx)))).rejects.toMatchObject({
        problem: "auth.read-only",
      });
    }
    await expect(resolve({ ...owner, role: "guest" })).rejects.toMatchObject({
      problem: "auth.guest",
    });
  } finally {
    await h.close();
  }
});

const callers = (turn: string): Caller[] => [
  person,
  other,
  thread("one", turn),
  thread("two", turn),
  ...(["west", "east"] as const).map((pod) => ({
    kind: "page" as const,
    page: `page:@${pod}/pages/check`,
    initiator: thread(pod, turn),
    load: { id: crypto.randomUUID(), document: key.target, expiresAt: Date.now() + 10000 },
  })),
  ...pairings.map((device) => ({
    kind: "external-mcp" as const,
    context: "private-" + crypto.randomUUID(),
    label: turn === "third" ? "renamed client" : "same client",
    device,
  })),
];
const inspect = (dir: string, fn: (db: DatabaseSync) => void) => {
  const db = new DatabaseSync(join(dir, "pe.db"));
  try {
    fn(db);
  } finally {
    db.close();
  }
};

test("two people, two threads, two threads acting through Pages and equally labelled pairings keep separate steps across reconnect", async () => {
  const dir = folder();
  let h = await open(dir);
  try {
    const first = await Promise.all(callers("first").map(h.mint));
    const authors = first.map((by) => workAuthor(by.caller)!);
    const ids = authors.map((a) => a.key);
    expect(new Set(ids).size).toBe(8);
    expect(authors.slice(-2).map((a) => a.by)).toEqual(["device", "device"]);
    for (const [i, by] of first.entries()) {
      const { write } = await h.put(by, [cell(String(i), i)]);
      expect(write.author).toBe(ids[i]);
      expect(write.by).toBe(authors[i]!.by);
      expect(write.patches.find((p) => p.value != null)?.value).toMatchObject({
        by: write.by,
        base: i,
        value: i,
      });
    }
    const before = await Promise.all(first.map(h.read));
    const steps = before.map((t) => t.undo && "step" in t.undo && t.undo.step);
    expect(steps.every(Boolean)).toBe(true);
    expect(new Set(steps).size).toBe(ids.length);
    expect(JSON.stringify([before, await h.view()])).not.toMatch(
      /private-|expiresAt|initiator|"context"/,
    );
    expect(withTimelineCaller("work.timeline", { works: [key], by: ids[1] }, person)).toMatchObject(
      { by: ids[0] },
    );
    await h.close();
    inspect(dir, (db) =>
      expect(
        db
          .prepare("SELECT by FROM work_edit ORDER BY ord")
          .all()
          .map((row) => row.by),
      ).toEqual(ids),
    );
    h = await open(dir);
    const reloaded = await Promise.all(callers("second").map(h.mint));
    expect(reloaded.slice(-2).map((by) => workAuthor(by.caller))).toEqual(authors.slice(-2));
    expect(await Promise.all(reloaded.map(h.read))).toEqual(before);
    for (const [i, by] of reloaded.entries()) {
      expect(await h.step(by, "undo", before[i]!.undo!)).toMatchObject({ ok: true });
      const doc = schema.parse((await h.view()).doc);
      expect(Object.keys(doc.rows.a ?? {})).toEqual(ids.map((_, n) => String(n)).slice(i + 1));
    }
    const redo = await Promise.all(reloaded.map(h.read));
    await h.close();
    h = await open(dir);
    const again = await Promise.all(callers("third").map(h.mint));
    for (const [i, by] of again.entries()) {
      expect((await h.read(by)).redo).toEqual(redo[i]!.redo);
      expect(await h.step(by, "redo", redo[i]!.redo!)).toMatchObject({ ok: true });
    }
    const doc = schema.parse((await h.view()).doc);
    expect(Object.values(doc.rows.a!).map((c) => (c.edit ?? c.suggestion)?.by)).toEqual(
      authors.map((a) => a.by),
    );
    await expect(
      h.mint({
        kind: "external-mcp",
        context: "private-device",
        label: "same client",
        device: "client label",
      }),
    ).rejects.toMatchObject({ problem: "device.unpaired" });
    const page = again[4]!;
    await settle(h.runs.apply({ type: "stop-requested", thread: "west", turn: "third" }));
    expect(await h.step(page, "undo", (await h.read(page)).undo!)).toMatchObject({ ok: false });
  } finally {
    await h.close();
  }
});

test("press boundaries, stale displayed step, independent redo and foreign direct inverse", async () => {
  const h = await open();
  try {
    const me = await h.mint(person),
      them = await h.mint(other);
    const a = await h.put(me, [cell("left", 1)]);
    const before = (await h.read(me)).undo!;
    await h.put(them, [cell("center", 2)]);
    const b = await h.put(me, [cell("right", 3)]);
    expect(await h.step(me, "undo", before)).toMatchObject({ ok: false, code: "stale_revision" });
    const restore = {
      kind: "restore" as const,
      expectedRevision: 3,
      restoreOf: 3,
      press: null,
      patches: b.write.inverse,
    };
    for (const [who, patches] of [
      [them, restore.patches],
      [me, a.write.inverse],
    ] as const)
      expect(await h.ws.write(key, key.route, who, { ...restore, patches })).toMatchObject({
        ok: false,
      });
    expect(await h.ws.write(key, key.route, me, restore)).toMatchObject({ ok: true, revision: 4 });
    expect(await h.ws.write(key, key.route, me, { ...restore, expectedRevision: 4 })).toMatchObject(
      { ok: false },
    );
    expect((await h.read(me)).undo).toEqual(before);
    const redo = (await h.read(me)).redo!;
    await h.put(them, [cell("center", 4)]);
    expect(await h.step(me, "redo", redo)).toMatchObject({ ok: true, revision: 6 });
    expect(await h.step(me, "undo", (await h.read(me)).undo!)).toMatchObject({ ok: true });
    await h.put(me, [cell("fresh", 9)]);
    expect((await h.read(me)).redo).toBeNull();
    expect((await h.view()).doc).toMatchObject({
      rows: { a: { left: { edit: { value: 1 } }, center: { edit: { value: 4 } } } },
    });
  } finally {
    await h.close();
  }
});

test("a group preflights every member before undo and cannot clobber a scalar parent or a publication", async () => {
  const h = await open();
  try {
    const me = await h.mint(person),
      them = await h.mint(other);
    const patch = (n: number) => ({ path: ["values", "branch", "a"], value: n });
    await h.put(me, [patch(1)]);
    await h.put(me, [cell("right", 3)]);
    const before = (await h.read(me)).undo!;
    await h.put(them, [{ path: ["values", "branch"], value: 5 }]);
    expect(await h.step(me, "undo", before)).toMatchObject({ ok: false });
    expect((await h.view()).revision).toBe(3);
    await h.step(them, "undo", (await h.read(them)).undo!);
    expect((await h.read(me)).undo).toEqual(before);
    expect(await h.ws.publish(key, key.route, them, [patch(2)], 4)).toMatchObject({ ok: true });
    expect(await h.ws.publish(key, key.route, them, [patch(1)], 5)).toMatchObject({ ok: true });
    expect((await h.read(me)).refusal.undo).toMatch(/changed elsewhere/);
    expect((await h.view()).revision).toBe(6);
  } finally {
    await h.close();
  }
});

test("an interrupted group restores nothing, and the whole step runs after reopen in forward order", async () => {
  const dir = folder();
  let h = await open(dir);
  try {
    const by = await h.mint(person);
    await h.put(by, [cell("left", 1)]);
    await h.put(by, [cell("left", 2)]);
    inspect(dir, (db) =>
      db.exec(
        `CREATE TRIGGER pause_restore BEFORE INSERT ON work_edit WHEN NEW.revision=4 BEGIN SELECT RAISE(ABORT,'group interrupted'); END`,
      ),
    );
    const undo = (await h.read(by)).undo!;
    const interrupted = await h.step(by, "undo", undo);
    expect(interrupted).toMatchObject({
      ok: false,
      error: expect.stringMatching(/work.undo failed/),
    });
    expect(await h.view()).toMatchObject({
      revision: 2,
      doc: { rows: { a: { left: { edit: { value: 2 } } } } },
    });
    await h.close();
    inspect(dir, (db) => db.exec("DROP TRIGGER pause_restore"));
    h = await open(dir);
    const reloaded = await h.mint(person);
    const remaining = await h.read(reloaded);
    expect(remaining.undo).toEqual(undo);
    expect(await h.step(reloaded, "undo", remaining.undo!)).toMatchObject({
      ok: true,
      revision: 4,
      doc: { rows: {}, units: "mm" },
    });
    const redo = (await h.read(reloaded)).redo!;
    inspect(dir, (db) =>
      db.exec(
        `CREATE TRIGGER pause_redo BEFORE INSERT ON work_edit WHEN NEW.revision=6 BEGIN SELECT RAISE(ABORT,'redo interrupted'); END`,
      ),
    );
    expect(await h.step(reloaded, "redo", redo)).toMatchObject({
      ok: false,
      error: expect.stringMatching(/work.undo failed/),
    });
    expect(await h.view()).toMatchObject({ revision: 4, doc: { rows: {}, units: "mm" } });
    await h.close();
    inspect(dir, (db) => db.exec("DROP TRIGGER pause_redo"));
    h = await open(dir);
    const resumed = await h.mint(person);
    expect((await h.read(resumed)).redo).toEqual(redo);
    expect(await h.step(resumed, "redo", redo)).toMatchObject({
      ok: true,
      revision: 6,
      doc: { rows: { a: { left: { edit: { value: 2 } } } } },
    });
    expect((await h.view()).history!.acks.slice(2).map((a) => a.restoreOf)).toEqual([2, 1, 4, 3]);
  } finally {
    await h.close();
  }
});

test("ambiguous flattened Pea and null stamps retain their past without granting a step", async () => {
  const dir = folder();
  let h = await open(dir);
  try {
    const by = await h.mint(thread("one", "old"));
    await h.put(by, [cell("left", 1)]);
    await h.put(by, [cell("right", 2)]);
    await h.close();
    inspect(dir, (db) =>
      db.exec(
        "UPDATE work_edit SET by=CASE WHEN revision=1 THEN 'pea:one' ELSE NULL END, record_json=json_remove(record_json, '$.continues')",
      ),
    );
    h = await open(dir);
    const reloaded = await h.mint(thread("one", "new"));
    const timeline = await h.read(reloaded);
    expect(timeline.undo).toBeNull();
    expect(timeline.rows.map((r) => "by" in r && r.by)).toEqual(["unknown", "unknown"]);
    expect((await h.view()).history!.acks.map((a) => a.actor)).toEqual([null, null]);
    expect(
      (await settle(Effect.result(h.workWrite.undo(key, reloaded, { restoreOf: 2 }))))._tag,
    ).toBe("Failure");
    expect((await h.view()).revision).toBe(2);

    const me = await h.mint(person);
    expect(await h.ws.publish(key, key.route, me, [cell("left", 3)], 2)).toMatchObject({
      ok: true,
    });
    await h.put(me, [cell("right", 4)]);
    const signed = await h.read(reloaded);
    expect(signed.rows.slice(0, 2)).toMatchObject([{ state: "superseded" }, { state: "applied" }]);
    expect(await h.ws.timeline([key], null)).toEqual(signed);
  } finally {
    await h.close();
  }
});

test("a foreign action arriving after selection blocks the recorded inverse until terminal evidence releases it", async () => {
  const h = await open();
  try {
    const me = await h.mint(thread("review", "first")),
      them = await h.mint(other);
    const journal = Context.get(h.ctx, ActionJournal);
    const first = await h.put(me, [cell("left", 1)], "authorized", true);
    const expected = (await h.read(me)).undo!;
    const begin = async (
      id: string,
      path: string[],
      outcome: "write" | "preview" | "reject" | "fail",
    ) => {
      const gate = Promise.withResolvers<void>();
      const started = Promise.withResolvers<void>();
      const cmd = defineCommand(
        { key: "design.review" },
        {
          bind: () =>
            Effect.gen(function* () {
              const current = yield* (yield* WorkRead).get(key);
              return {
                prepared: {},
                claims: [],
                consumes: [
                  {
                    kind: "work" as const,
                    probe: { handle: { key, revision: current.revision }, paths: [path] },
                    expected: z.json().parse(current.doc),
                  },
                ],
                footprint:
                  outcome === "preview" ? [] : [{ kind: "document" as const, key: key.target }],
              };
            }),
          run: () =>
            Effect.gen(function* () {
              started.resolve();
              yield* Effect.promise(() => gate.promise);
              if (outcome === "fail" || outcome === "reject")
                return yield* new Refused({
                  next: { kind: "again" },
                  problem: "domain.refused",
                  status: 409,
                  message: "rejected by reviewer",
                });
              return { result: { accepted: true } };
            }),
        },
      );
      await settle(
        journal
          .execute(cmd, {}, them, { id, wait: false })
          .pipe(Effect.provide(h.ctx), Effect.provide(FeedDepsNoopLayer)),
      );
      await started.promise;
      return async () => {
        if (outcome === "reject") await settle(journal.cancel(id, them));
        gate.resolve();
        return settle(journal.wait(id));
      };
    };
    const finish = await begin("unrelated", ["rows", "a", "right"], "write");
    expect((await h.read(me)).undo).toEqual(expected);
    await finish();
    const path = ["rows", "a", "left"];
    for (const outcome of ["preview", "fail", "reject", "write"] as const) {
      const release = await begin(outcome, path, outcome);
      const during = await h.read(me);
      expect(during.undo).toBeNull();
      expect(during.refusal.undo).toContain(outcome);
      expect(
        await h.ws.write(key, key.route, me, {
          kind: "restore",
          expectedRevision: 1,
          restoreOf: 1,
          press: null,
          patches: first.write.inverse,
        }),
      ).toMatchObject({ ok: false });
      expect((await h.view()).revision).toBe(1);
      const done = await release();
      expect(done.state).toBe(
        outcome === "reject" ? "cancelled" : outcome === "fail" ? "failed" : "succeeded",
      );
      const after = await h.read(me);
      const edit = after.rows.find((r) => r.kind === "edit");
      if (outcome === "reject")
        expect(edit).toMatchObject({ notWritten: { invocation: "reject", rejected: false } });
      else expect(edit).not.toHaveProperty("notWritten");
      expect(after.undo).toEqual(outcome === "write" ? null : expected);
    }
    expect(await h.step(me, "undo", expected)).toMatchObject({ ok: false });
    expect((await h.view()).revision).toBe(1);
  } finally {
    await h.close();
  }
});

test("retention never turns the tail of a group into an independent undo", async () => {
  const h = await open();
  try {
    const me = await h.mint(person),
      them = await h.mint(other);
    for (let i = 0; i < 257; i++) {
      if (i === 256) {
        expect((await h.read(me)).refusal.undo).toMatch(/incomplete/);
        expect((await settle(Effect.result(h.workWrite.undo(key, me))))._tag).toBe("Failure");
      }
      await settle(
        h.workWrite.put(
          key,
          {
            expectedRevision: i,
            patches: [{ path: ["values", i < 2 ? "own" : "foreign"], value: i }],
            press: "same",
          },
          i < 2 ? me : them,
        ),
      );
    }
    const timeline = await h.read(me);
    expect(timeline.rows.length).toBe(256);
    expect(timeline.undo).toBeNull();
    expect(timeline.refusal.undo).toMatch(/incomplete/);
    expect((await settle(Effect.result(h.workWrite.undo(key, me, { restoreOf: 2 }))))._tag).toBe(
      "Failure",
    );
    expect((await h.view()).revision).toBe(257);
  } finally {
    await h.close();
  }
});

test("server stamps, seed CAS, direct patch refusal, stale writes and history bounds", async () => {
  const h = await open();
  try {
    const me = await h.mint(person);
    const seed = {
      rows: { a: { one: { edit: { value: 1 } } } },
      values: { array: [1, 2], scalar: null },
    };
    expect(await h.ws.start(key, seed, me)).toMatchObject({
      ok: true,
      doc: { rows: { a: { one: { edit: { by: "human", base: 0 } } } } },
    });
    expect(await h.ws.start(key, seed, me)).toMatchObject({ ok: false });
    expect(() =>
      h.ws.validateSeed(key, { rows: { a: { bad: { edit: { value: 1, by: "pea" } } } } }, me),
    ).toThrow();
    const edit = {
      kind: "apply" as const,
      expectedRevision: 1,
      press: "test",
      patches: [cell("one", 2)],
    };
    for (const patch of [
      { path: ["rows", "a", "one", "edit", "by"], value: "pea" },
      { path: ["rows", "a"], value: { bad: { edit: { value: 2, by: "pea" } } } },
      { path: ["rows", "a", "one", "invalid"], value: "forged" },
      { path: ["values", "__proto__", "bad"], value: true },
      { path: ["values", "array", "0"], value: 3 },
      { path: ["values", "scalar", "key"], value: true },
      { path: ["basis"], value: {} },
    ])
      expect(await h.ws.write(key, key.route, me, { ...edit, patches: [patch] })).toMatchObject({
        ok: false,
      });
    expect(await h.ws.write(key, key.route, me, { ...edit, press: null })).toMatchObject({
      ok: false,
    });
    expect(
      await h.ws.write(key, key.route, me, { ...edit, meta: "💡".repeat(1024) }),
    ).toMatchObject({ ok: false, code: "meta_too_large" });
    const both = await Promise.all([
      h.ws.write(key, key.route, me, edit),
      h.ws.write(key, key.route, me, edit),
    ]);
    expect(both).toMatchObject([
      { ok: true, revision: 2 },
      { ok: false, code: "stale_revision" },
    ]);
    expect(await h.step(me, "undo", (await h.read(me)).undo!)).toMatchObject({
      ok: true,
      doc: { rows: { a: { one: { edit: { value: 1, base: 0 } } } } },
    });
    expect((await h.read(me)).undo).toBeNull();
  } finally {
    await h.close();
  }
});

test("two booted hosts isolate registered routes, announcements and settings undo through teardown", async () => {
  const first = await open(),
    second = await open();
  const attach = (h: typeof first, route: string) => {
    const unregister = h.ws.register({
      spec: {
        route,
        title: route,
        description: route,
        scopeKind: "document",
        schema,
        settingsOwners: ["toolbar"],
      },
    });
    const source = hostTimeline(h.ws, async () => [], createHomeWriteTimelineSource(h.ctx));
    const query = { works: [], document: key };
    const members = () => source.members(query);
    const read = () => source.read(members(), workAuthor(person)!.key);
    const events: unknown[] = [];
    const unsubscribe = h.ws.subscribe((event) => events.push(event));
    return {
      read,
      members,
      events,
      source,
      query,
      dispose: () => {
        unsubscribe();
        unregister();
      },
    };
  };
  const a = attach(first, "west"),
    b = attach(second, "east");
  try {
    expect(a.members().map((k) => k.route)).toContain("west");
    expect(a.members().map((k) => k.route)).not.toContain("east");
    expect(b.members().map((k) => k.route)).not.toContain("west");
    const me = await first.mint(person);
    await first.put(me, [cell("left", 1)]);
    expect(a.events).toHaveLength(1);
    expect(b.events).toEqual([]);
    const value = "page:@pages/isolated";
    expect(
      await writeSettingTier(
        { owner: "toolbar", tier: "user", path: ["ribbon"], value, expectedSha256: null },
        { identity: me, services: first.ctx },
      ),
    ).toMatchObject({ ok: true });
    const displayed = await a.read();
    expect(displayed.undo).toMatchObject({ homeWrite: 1 });
    expect((await b.read()).rows).toEqual([]);
    b.dispose();
    await second.close();
    expect((await a.read()).undo).toEqual(displayed.undo);
    await a.source.step({ ...a.query, direction: "undo", expected: displayed.undo! }, me);
    expect((await a.read()).undo).toHaveProperty("step");
  } finally {
    a.dispose();
    b.dispose();
    await first.close();
    await second.close();
  }
});

test("an unpressed write never joins a literal revision label, and a longer press replaces the displayed step", async () => {
  const h = await open();
  try {
    const me = await h.mint(thread("one", "edit"));
    await settle(
      h.workWrite.put(
        key,
        { expectedRevision: 0, patches: [{ path: ["values", "keep"], value: 4 }] },
        me,
      ),
    );
    await h.put(me, [cell("left", 1)], "r1");
    const seen = (await h.read(me)).undo!;
    await h.put(me, [cell("right", 2)], "r1");
    expect(await h.step(me, "undo", seen)).toMatchObject({ ok: false, code: "stale_revision" });
    expect(await h.step(me, "undo", (await h.read(me)).undo!)).toMatchObject({
      ok: true,
      revision: 5,
      doc: { values: { keep: 4 } },
    });
    expect(schema.parse((await h.view()).doc).rows).toEqual({});
    expect((await h.read(me)).undo).not.toBeNull();
  } finally {
    await h.close();
  }
});

const settingsFile = bindFile({ home: "user", path: "Settings/pea.json" });
const layout = bindWork("layout", key.target);
const cellPath = ["rows", "a", "left", "edit"];
const target = (product: string) => ({ at: "cell" as const, product, cell: "rows.a.left" });

async function pasted(
  cells: readonly string[] = ["left"],
  works = [key, layout, settingsFile],
  dir = folder(),
) {
  revit = async () => ({ kind: "succeeded", result: null });
  const h = await open(dir);
  const services = <A, E>(effect: Effect.Effect<A, E, any>) =>
    settle(
      effect.pipe(Effect.provide(h.ctx), Effect.provide(FeedDepsNoopLayer)) as Effect.Effect<A, E>,
    );
  h.ws.register({
    spec: {
      route: layout.route,
      title: "Layout",
      description: "Layout",
      scopeKind: "document",
      schema,
    },
  });
  h.ws.register(
    createRouteRegistrations(services).find(({ spec }) => spec.route === settingsFile.route)!,
  );
  const me = await h.mint(person);
  const at = async (work: WorkKey) => (await h.ws.view(work, work.route))!;
  const saved = settingsFileBytes({ owner: "pea", tier: "user", pointer: null });
  const staged = await h.ws.stage(
    await Promise.all(
      works.map(async (work) => ({
        key: work,
        seen: (await at(work)).revision,
        ...(work === settingsFile && {
          basis: () => ({
            file: settingsFile.binding === "file" && settingsFile.file,
            rawContent: saved.rawContent ?? "{}",
            sha256: saved.sha256,
          }),
        }),
        cells:
          work === settingsFile
            ? [
                {
                  target: target(work.route),
                  patches: [
                    {
                      path: ["fields", "/standing/fans", "edit"],
                      value: { value: saved.rawContent?.includes("apply") ? "stage" : "apply" },
                    },
                  ],
                },
              ]
            : cells.map((name) => ({ target: target(work.route), patches: [cell(name, 450)] })),
      })),
    ),
    me,
    { id: "paste", label: "Paste 2 cells" },
  );
  expect(staged, JSON.stringify(staged)).toMatchObject({ ok: true });
  const journal = Context.get(h.ctx, ActionJournal);
  const write = (
    work: WorkKey,
    id = `write-${work.route}`,
    by = me,
    fail = false,
    names = ["left"],
  ) =>
    services(
      journal.execute(
        defineCommand(
          { key: `${work.route}.apply` },
          {
            bind: () =>
              Effect.gen(function* () {
                const { doc, revision } = yield* (yield* WorkRead).get(work);
                const cells = names.map((name) => ({
                  work,
                  consumedAt: revision,
                  path: ["rows", "a", name, "edit"],
                  valueHash: valueHashOf(schema.parse(doc).rows.a![name]!.edit!),
                }));
                return {
                  prepared: cells,
                  claims: [],
                  retirementCells: cells,
                  consumes: [
                    {
                      kind: "work" as const,
                      probe: { handle: { key: work, revision }, paths: [] },
                      expected: z.json().parse(doc),
                    },
                  ],
                  footprint: [{ kind: "document" as const, key: key.target }],
                };
              }),
            run: (written, step) =>
              Effect.gen(function* () {
                const sent = yield* step.contributed({ kind: "model", key: "write", input: {} });
                if (sent.outcome.kind !== "succeeded") return {};
                yield* step.retire(written, { kind: "op-attempt", stepId: sent.stepId });
                if (fail)
                  return yield* new Refused({
                    next: { kind: "internal" },
                    problem: "step.failed",
                    status: 500,
                    message: "The write landed and the rest failed",
                  });
                return { result: { written: true } };
              }),
          },
        ),
        {},
        by,
        { id },
      ),
    );
  const save = async () =>
    services(
      journal.execute(
        settingsFileExecutors(Context.get(h.ctx, RevitFleet), {
          homesServices: h.ctx,
          workspace: h.ws,
        })["settings.apply"],
        commands["settings.apply"].input.parse({
          work: { key: settingsFile, revision: (await at(settingsFile)).revision },
        }),
        me,
      ),
    );
  const timeline = async (order: readonly WorkKey[] = works) =>
    workTimelineSchema.parse(await h.timeline.read([...order], workAuthor(me.caller)!.key));
  const press = (
    direction: "undo" | "redo",
    expected: StepRef,
    order: readonly WorkKey[] = works,
  ) => h.timeline.step({ works: [...order], direction, expected }, me);
  const drafted = async (work: WorkKey) => {
    const { doc } = await at(work);
    return work === settingsFile
      ? settingsRouteState.schema.parse(doc).fields["/standing/fans"]?.edit != null
      : schema.parse(doc).rows.a?.left?.edit != null;
  };
  return { ...h, me, at, write, save, timeline, press, drafted, path: saved.path };
}
const both = [key, settingsFile];

test("when the model took its half and the file did not, Undo takes back the file's draft and names what it left", async () => {
  const h = await pasted(["left"], both);
  try {
    const whole = (await h.timeline()).undo!;
    expect(whole.label).toBe("Paste 2 cells");
    expect(await h.write(key)).toMatchObject({ state: "succeeded" });
    mkdirSync(dirname(h.path), { recursive: true });
    chmodSync(dirname(h.path), 0o555);
    expect(await h.save().finally(() => chmodSync(dirname(h.path), 0o755))).toMatchObject({
      state: "failed",
    });
    const written = await h.at(key);
    expect([await h.drafted(key), await h.drafted(settingsFile)]).toEqual([false, true]);

    const left = "Paste 2 cells (leaves design, already written)";
    const { undo, refusal } = await h.timeline();
    expect({ label: undo?.label, refusal: refusal.undo }).toEqual({ label: left, refusal: null });
    expect(await h.press("undo", whole)).toMatchObject({ ok: false, code: "stale_revision" });
    expect(await h.drafted(settingsFile)).toBe(true);
    expect(await h.press("undo", undo!)).toMatchObject({ ok: true });
    expect(await h.drafted(settingsFile)).toBe(false);

    const after = await h.timeline();
    expect(after.undo).toBeNull();
    expect(after.refusal.undo).toMatch(/a write \(write-design\) already consumed it/);
    expect(after.redo?.label).toBe("Paste 2 cells");
    expect(await h.press("redo", after.redo!)).toMatchObject({ ok: true });
    expect(await h.drafted(settingsFile)).toBe(true);
    expect((await h.timeline()).undo?.label).toBe(left);
    expect(await h.at(key)).toEqual(written);
  } finally {
    await h.close();
  }
});

test("written members may be any of the paste's, in any order, and a paste written whole is refused", async () => {
  const orders = [
    [key, layout, settingsFile],
    [settingsFile, key, layout],
    [key, settingsFile, layout],
  ];
  const h = await pasted();
  try {
    expect(await h.save()).toMatchObject({ state: "succeeded" });
    for (const order of orders)
      expect((await h.ws.timeline(order, workAuthor(h.me.caller)!.key)).undo?.label).toBe(
        "Paste 2 cells (leaves user Settings/pea.json, already written)",
      );
    await h.write(key);
    for (const order of orders) {
      const { undo } = await h.ws.timeline(order, workAuthor(h.me.caller)!.key);
      expect(undo?.label).toMatch(/^Paste 2 cells \(leaves .*, already written\)$/);
      expect(undo?.label).toContain("design");
      expect(undo?.label).toContain("user Settings/pea.json");
      expect(await h.ws.step(order, h.me, "undo", undo!)).toMatchObject({ ok: true });
      expect(await h.drafted(layout)).toBe(false);
      const { redo } = await h.ws.timeline(order, workAuthor(h.me.caller)!.key);
      expect(await h.ws.step(order, h.me, "redo", redo!)).toMatchObject({ ok: true });
    }
    await h.write(layout);
    const { undo, refusal } = await h.ws.timeline(orders[0]!, workAuthor(h.me.caller)!.key);
    expect(undo).toBeNull();
    expect(refusal.undo).toMatch(/already consumed it/);
  } finally {
    await h.close();
  }
});

const refuses = async (h: Awaited<ReturnType<typeof pasted>>, why: RegExp) => {
  const before = await Promise.all(both.map(h.at));
  for (const order of [both, both.toReversed()]) {
    const { undo, refusal } = await h.timeline(order);
    expect(undo).toBeNull();
    expect(refusal.undo).toMatch(why);
  }
  expect(await Promise.all(both.map(h.at))).toEqual(before);
};

test("a write that is running, unknown, incomplete or no longer on record refuses the whole paste", async () => {
  const running = await pasted(["left"], both);
  try {
    const gate = Promise.withResolvers<AttemptOutcome>();
    const sent = Promise.withResolvers<void>();
    revit = () => (sent.resolve(), gate.promise);
    const whole = (await running.timeline()).undo!;
    const writing = running.write(key);
    await sent.promise;
    await refuses(running, /write-design/);
    expect(await running.press("undo", whole)).toMatchObject({ ok: false });
    gate.resolve({ kind: "unknown", dispatched: true, message: "Revit did not answer" });
    expect(await writing).toMatchObject({ state: "unknown" });
    await refuses(running, /write-design/);
    revit = async () => ({ kind: "succeeded", result: null });
    expect(await running.write(key, "again")).toMatchObject({ state: "succeeded" });
    expect(await running.drafted(key)).toBe(false);
    await refuses(running, /write-design|again/);
    expect(await running.drafted(settingsFile)).toBe(true);
  } finally {
    await running.close();
  }
  const incomplete = await pasted(["left"], both);
  try {
    expect(await incomplete.write(key, "half", incomplete.me, true)).toMatchObject({
      state: "incomplete",
      retirements: [{ route: "design" }],
    });
    await refuses(incomplete, /half/);
  } finally {
    await incomplete.close();
  }
  const dir = folder();
  const forgotten = await pasted(["left"], both, dir);
  try {
    await forgotten.write(key);
    expect((await forgotten.timeline()).undo).not.toBeNull();
    inspect(dir, (db) =>
      db.exec("UPDATE command SET receipt_json=json_set(receipt_json, '$.consumes', json('[]'))"),
    );
    await refuses(forgotten, /write-design/);
  } finally {
    await forgotten.close();
  }
});

test("a half written member, and a member changed elsewhere, refuse the whole paste", async () => {
  const partly = await pasted(["left", "right"], both);
  try {
    expect(await partly.write(key)).toMatchObject({ state: "succeeded" });
    await refuses(partly, /write-design/);
  } finally {
    await partly.close();
  }
  const theirs: [WorkKey, RouteStatePatch][] = [
    [key, cell("left", 500)],
    [settingsFile, { path: ["fields", "/standing/fans", "edit"], value: { value: "stage" } }],
  ];
  for (const [work, patch] of theirs) {
    const h = await pasted(["left"], both);
    try {
      await h.write(key);
      const undo = (await h.timeline()).undo!;
      const result = await h.ws.write(work, work.route, await h.mint(other), {
        kind: "apply",
        press: "theirs",
        patches: [patch],
        expectedRevision: (await h.at(work)).revision,
      });
      expect(result).toMatchObject({ ok: true });
      await refuses(h, work === key ? /write-design/ : /changed elsewhere/);
      expect(await h.press("undo", undo)).toMatchObject({ ok: false });
    } finally {
      await h.close();
    }
  }
});

test("a write vouches only for an edit it read, never for the same value drafted again later", async () => {
  const design = (doc: unknown) => schema.parse(doc).rows.a?.left?.edit;
  const setting = (doc: unknown) =>
    settingsRouteState.schema.parse(doc).fields["/standing/fans"]!.edit!;
  const seen: unknown[] = [];
  for (const [again, between] of [
    ["typed", []],
    ["typed", [500]],
    ["put back", []],
    ["put back", [500]],
  ] as const) {
    const h = await pasted(["left"], both);
    try {
      const first = design((await h.at(key)).doc)!;
      const second = setting((await h.at(settingsFile)).doc);
      const receipt = await h.write(key);
      expect(receipt).toMatchObject({ state: "succeeded" });
      expect(await h.press("undo", (await h.timeline()).undo!)).toMatchObject({ ok: true });
      for (const value of between) {
        await h.put(h.me, [cell("left", value)], `between-${value}`);
        expect(await h.write(key, `write-${value}`)).toMatchObject({ state: "succeeded" });
      }
      const [model, file] = await Promise.all(both.map(h.at));
      const typed = ({ value }: { value?: unknown }) => ({ value });
      const [a, b] = again === "typed" ? [typed(first), typed(second)] : [first, second];
      if (again === "typed")
        expect(
          await h.ws.stage(
            [
              {
                key,
                seen: model!.revision,
                cells: [{ target: target("design"), patches: [{ path: cellPath, value: a }] }],
              },
              {
                key: settingsFile,
                seen: file!.revision,
                cells: [
                  {
                    target: target("settings"),
                    patches: [{ path: ["fields", "/standing/fans", "edit"], value: b }],
                  },
                ],
              },
            ],
            h.me,
            { id: "again", label: "Paste again" },
          ),
        ).toMatchObject({ ok: true });
      else
        await settle(
          h.workWrite.putAll(
            [
              { key, seen: model!, patches: [{ path: cellPath, value: a }] },
              {
                key: settingsFile,
                seen: file!,
                patches: [{ path: ["fields", "/standing/fans", "edit"], value: b }],
              },
            ].map(({ key: work, seen, patches }) => ({
              key: work,
              update: {
                patches,
                expectedRevision: seen.revision,
                press: "again",
                label: "Paste again",
              },
            })),
            h.me,
          ),
        );
      const { undo } = await h.timeline();
      expect(await h.press("undo", undo!)).toMatchObject({ ok: true });
      seen.push([again, between.length, undo!.label, await h.drafted(key)]);
      expect(await h.drafted(settingsFile)).toBe(false);
      expect(await settle(Context.get(h.ctx, ActionJournal).wait("write-design"))).toEqual(receipt);
    } finally {
      await h.close();
    }
  }
  expect(seen).toEqual([
    ["typed", 0, "Paste again", false],
    ["typed", 1, "Paste again", false],
    ["put back", 0, "Paste again", false],
    ["put back", 1, "Paste again", false],
  ]);
});

const failSave = async (h: Awaited<ReturnType<typeof pasted>>) => {
  mkdirSync(dirname(h.path), { recursive: true });
  chmodSync(dirname(h.path), 0o555);
  expect(await h.save().finally(() => chmodSync(dirname(h.path), 0o755))).toMatchObject({
    state: "failed",
  });
};
const choose = (h: Awaited<ReturnType<typeof pasted>>, press = "choice") =>
  h.put(h.me, [cell("choice", 1)], press);
const applyAll = (h: Awaited<ReturnType<typeof pasted>>, names = ["left", "choice"]) =>
  h.write(key, "write-all", h.me, false, names);

test("Undo reaches a half-written paste beneath the written choice staged after it, and only its draft moves", async () => {
  const h = await pasted(["left"], both);
  try {
    await choose(h);
    expect(await applyAll(h)).toMatchObject({ state: "succeeded" });
    await failSave(h);
    const written = await h.at(key);
    const left = "Paste 2 cells (leaves design, already written)";
    for (const order of [both, both.toReversed()])
      expect((await h.timeline(order)).undo?.label).toBe(left);

    expect(await h.press("undo", (await h.timeline()).undo!)).toMatchObject({ ok: true });
    expect(await h.drafted(settingsFile)).toBe(false);
    const after = await h.timeline();
    expect(after.undo).toBeNull();
    expect(after.refusal.undo).toMatch(/^Cannot undo "Edit Work": a write \(write-all\)/);

    expect(await h.press("redo", after.redo!)).toMatchObject({ ok: true });
    expect(await h.drafted(settingsFile)).toBe(true);
    expect((await h.timeline()).undo?.label).toBe(left);
    expect(await h.at(key)).toEqual(written);
  } finally {
    await h.close();
  }
});

test("the same Work's own draft beneath a written choice undoes, redoes and undoes again", async () => {
  const h = await pasted(["left"], [key]);
  try {
    await choose(h);
    expect(await applyAll(h, ["choice"])).toMatchObject({ state: "succeeded" });
    for (let i = 0; i < 2; i++) {
      const { undo } = await h.timeline();
      expect(undo?.label).toBe("Paste 2 cells");
      expect(await h.press("undo", undo!)).toMatchObject({ ok: true });
      expect(await h.drafted(key)).toBe(false);
      const { undo: again, redo, refusal } = await h.timeline();
      expect(again).toBeNull();
      expect(refusal.undo).toMatch(/already consumed it/);
      expect(await h.press("redo", redo!)).toMatchObject({ ok: true });
      expect(await h.drafted(key)).toBe(true);
    }
  } finally {
    await h.close();
  }
});

test("with every step written, Undo still answers for the newest one", async () => {
  const h = await pasted(["left"], [key]);
  try {
    await h.ws.write(key, key.route, h.me, {
      kind: "apply",
      press: "choice",
      label: "Choose the schedule",
      patches: [cell("choice", 1)],
      expectedRevision: (await h.at(key)).revision,
    });
    expect(await applyAll(h)).toMatchObject({ state: "succeeded" });
    expect(await h.timeline()).toMatchObject({
      undo: null,
      refusal: {
        undo: 'Cannot undo "Choose the schedule": a write (write-all) already consumed it',
      },
    });
  } finally {
    await h.close();
  }
});

test("Undo never reaches past a choice that is running, unknown, incomplete, half written or edited by someone else", async () => {
  for (const held of ["running", "unknown", "incomplete", "half", "foreign"] as const) {
    const h = await pasted(["left"], both);
    try {
      const gate = Promise.withResolvers<AttemptOutcome>();
      const sent = Promise.withResolvers<void>();
      expect(await h.write(key)).toMatchObject({ state: "succeeded" });
      await failSave(h);
      await h.put(
        h.me,
        [cell("choice", 1), ...(held === "half" ? [cell("other", 2)] : [])],
        "choice",
      );
      if (held === "running" || held === "unknown") revit = () => (sent.resolve(), gate.promise);
      const writing = h.write(key, "choose", h.me, held === "incomplete", ["choice"]);
      if (held === "running" || held === "unknown") await sent.promise;
      if (held === "unknown")
        gate.resolve({ kind: "unknown", dispatched: true, message: "Revit did not answer" });
      if (held !== "running") await writing;
      if (held === "foreign") await h.put(await h.mint(other), [cell("choice", 9)], "theirs");
      const { undo, refusal } = await h.timeline();
      expect({ held, undo, refusal: refusal.undo }).toEqual({
        held,
        undo: null,
        refusal: expect.stringMatching(/a write \(choose\) already consumed it/),
      });
      expect(await h.drafted(settingsFile)).toBe(true);
      gate.resolve({ kind: "succeeded", result: null });
      await writing;
    } finally {
      await h.close();
    }
  }
});

test("Undo beneath a written choice stops at a paste someone else changed, and never takes their step", async () => {
  const h = await pasted(["left"], both);
  try {
    await choose(h);
    expect(await applyAll(h)).toMatchObject({ state: "succeeded" });
    await h.put(await h.mint(other), [cell("left", 500)], "theirs");
    const { undo, refusal } = await h.timeline();
    expect(undo).toBeNull();
    expect(refusal.undo).toMatch(/already consumed it/);
    expect(await h.drafted(settingsFile)).toBe(true);
  } finally {
    await h.close();
  }
});
