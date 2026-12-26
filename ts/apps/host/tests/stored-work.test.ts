import {
  bindWork,
  documentKeySchema,
  draftCellSchema,
  personKeySchema,
  type Caller,
} from "@pe/host-contracts/agent";
import {
  RunRegistry,
  workAuthor,
  WorkRead,
  WorkRoutes,
  WorkWrite,
  writer,
  type Writer,
} from "@pe/host-core";
import { closeSharedPeDb } from "@pe/host-internal/sqlite";
import { RouteWorkspace } from "@pe/runtime";
import { Context, Effect, Exit, Layer, Scope } from "effect";
import { DatabaseSync } from "node:sqlite";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "vite-plus/test";
import { z } from "zod";
import { mkdtempSync } from "../../../tests/isolated-home/storage.ts";
import { desktopHostLayer } from "../src/compose.ts";
import { resolveDesktopHostConfig } from "../src/desktop-config.ts";
import { hostTimeline } from "../src/reads/work-timeline.ts";
import { settle } from "./effect-test.ts";

const key = bindWork("sizing", documentKeySchema.parse("stored-work"));
const sizes = (max: number) => ({
  size: z.record(z.string(), draftCellSchema(z.number().max(max))).default({}),
});
const wide = { schemaVersion: 1, schema: z.object({ ...sizes(1000), old: z.json().optional() }) };
const tight = { schemaVersion: 2, schema: z.object(sizes(100)) };
const person: Caller = { kind: "human", via: "local", person: personKeySchema.parse("alex") };
const pea: Caller = {
  kind: "pea",
  context: "t3:one:first",
  thread: "one",
  run: { thread: "one", turn: "first" },
};

async function open(dir: string, declared?: { schemaVersion: number; schema: z.ZodObject }) {
  const scope = Scope.makeUnsafe();
  const ctx = await settle(
    Layer.buildWithScope(
      desktopHostLayer(resolveDesktopHostConfig(), {
        ports: {
          authorityDb: { path: join(dir, "pe.db") },
          cacheDb: { path: join(dir, "cache.db") },
          blobs: { rootDir: join(dir, "blobs") },
        },
      }),
      scope,
    ),
  );
  const workWrite = Context.get(ctx, WorkWrite);
  const workspace = new RouteWorkspace({
    registrations: declared
      ? [
          {
            spec: {
              route: key.route,
              title: "Sizing",
              description: "Sizing",
              scopeKind: "document",
              ...declared,
            },
          },
        ]
      : [],
    workRead: Context.get(ctx, WorkRead),
    workWrite,
    workRoutes: Context.get(ctx, WorkRoutes),
    run: settle,
  });
  const timeline = hostTimeline(workspace, async () => []);
  const mint = async (caller: Caller) => {
    if (caller.kind === "pea")
      await settle(Context.get(ctx, RunRegistry).open(caller.run!, [], false));
    return settle(
      writer({ caller, readOnly: false, requestId: crypto.randomUUID() }).pipe(Effect.provide(ctx)),
    );
  };
  const view = async () => (await workspace.view(key, key.route))!;
  return {
    mint,
    view,
    workWrite,
    write: async (by: Writer, id: string, value: unknown) =>
      workspace.write(key, key.route, by, {
        kind: "apply",
        press: crypto.randomUUID(),
        expectedRevision: (await view())?.revision ?? 0,
        patches: [{ path: ["size", id, "edit"], value: { value } }],
      }),
    undo: async (by: Writer) => {
      const works = timeline.members({ works: [key] });
      const { undo } = await timeline.read(works, workAuthor(by.caller)!.key);
      return timeline.step({ works: [key], direction: "undo", expected: undo! }, by);
    },
    close: async () => {
      await settle(Scope.close(scope, Exit.void));
      closeSharedPeDb(join(dir, "pe.db"));
    },
  };
}

function raw<A>(dir: string, use: (db: DatabaseSync) => A): A {
  const db = new DatabaseSync(join(dir, "pe.db"));
  try {
    return use(db);
  } finally {
    db.close();
  }
}
const storedDoc = (dir: string) =>
  raw(dir, (db) =>
    String(
      db.prepare("SELECT doc_json AS doc FROM subject WHERE scope_key LIKE 'sizing/%'").get()!.doc,
    ),
  );
const folder = () => mkdtempSync(join(tmpdir(), "pe-stored-work-"));

async function seeded(dir: string) {
  const h = await open(dir, wide);
  const me = await h.mint(person);
  expect(await h.write(me, "main", 500)).toMatchObject({ ok: true });
  expect(await h.write(me, "branch", 50)).toMatchObject({ ok: true });
  expect(
    await settle(
      h.workWrite.put(
        key,
        { expectedRevision: 2, patches: [{ path: ["old"], value: { note: "kept" } }] },
        me,
      ),
    ),
  ).toMatchObject({ revision: 3 });
  await h.close();
  return storedDoc(dir);
}

test("a tightened domain and a bumped schema version keep every stored byte through an edit, an undo and a restart", async () => {
  const dir = folder();
  const original = await seeded(dir);
  let h = await open(dir, tight);
  try {
    const me = await h.mint(person);
    const before = await h.view();
    expect(before).toMatchObject({
      revision: 3,
      doc: { size: { branch: { edit: { value: 50 } } } },
    });
    expect(before.doc).not.toHaveProperty("size.main");
    expect(before.doc).not.toHaveProperty("old");
    expect(before.problems.map(({ path }) => path)).toEqual(
      expect.arrayContaining([["size", "main", "edit", "value"], ["old"]]),
    );

    expect(before.problems).toContainEqual(
      expect.objectContaining({ path: ["size", "main", "edit", "value"], stored: 500 }),
    );

    expect(await h.write(me, "branch", 60)).toMatchObject({
      ok: true,
      revision: 4,
      problems: before.problems,
    });
    expect(JSON.parse(storedDoc(dir))).toMatchObject({
      old: { note: "kept" },
      size: { main: { edit: { value: 500 } }, branch: { edit: { value: 60 } } },
    });
    for (const [id, value] of [
      ["branch", 700],
      ["main", 600],
      ["other", 900],
    ] as const)
      expect(await h.write(me, id, value)).toMatchObject({ ok: false });
    expect((await h.view()).revision).toBe(4);

    expect(await h.undo(me)).toMatchObject({ ok: true, revision: 5 });
    await h.close();
    expect(JSON.parse(storedDoc(dir))).toEqual(JSON.parse(original));

    h = await open(dir, wide);
    expect(await h.view()).toMatchObject({
      revision: 5,
      problems: [],
      doc: JSON.parse(original) as object,
    });
  } finally {
    await h.close();
  }
});

test("Work of a route nothing declares refuses a write and still reads", async () => {
  const dir = folder();
  const original = await seeded(dir);
  const h = await open(dir);
  try {
    const me = await h.mint(person);
    expect(await h.view()).toMatchObject({ revision: 3, doc: JSON.parse(original) as object });
    expect(await h.write(me, "branch", 60)).toMatchObject({ ok: false });
    const refused = await settle(
      Effect.flip(h.workWrite.put(key, { doc: { size: {} }, expectedRevision: 3 }, me)),
    );
    expect(refused.problem).toBe("work.route-unknown");
    expect(storedDoc(dir)).toBe(original);
  } finally {
    await h.close();
  }
});

test("a Page click belongs to the person with the Page as its surface, and their undo leaves Pea's edit alone", async () => {
  const dir = folder();
  const h = await open(dir, wide);
  try {
    const page = "page:@pages/sizing";
    const click = await h.mint({ kind: "page", page, initiator: person });
    const agent = await h.mint(pea);
    const me = await h.mint(person);
    const clicked = await h.write(click, "main", 100);
    expect(clicked).toMatchObject({
      ok: true,
      doc: { size: { main: { edit: { by: "human" } } } },
      write: {
        by: "human",
        author: workAuthor(person)!.key,
        actor: person,
        surface: { kind: "page", id: page },
      },
    });
    expect(await h.write(agent, "branch", 50)).toMatchObject({ ok: true, write: { by: "pea" } });
    expect(await h.undo(me)).toMatchObject({ ok: true });
    expect((await h.view()).doc).toEqual({
      size: {
        branch: { edit: null, suggestion: expect.objectContaining({ value: 50, by: "pea" }) },
      },
    });
  } finally {
    await h.close();
  }
});
