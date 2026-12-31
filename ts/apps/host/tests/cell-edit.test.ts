import { stageGridEdits } from "../../../packages/ui/src/grid/staging.ts";
import {
  bindFile,
  bindWork,
  cellTargetId,
  cellEditVersion,
  canonicalTargetKey,
  parameterValuesWork,
  parameterValuesDocSchema,
  documentKeySchema,
  draftCellSchema,
  settingsRouteState,
  unreviewed,
  uniqueIdSchema,
  type CellEditRequest,
  type CellTarget,
  type WorkHandle,
} from "@pe/host-contracts/agent";
import { subjectCode } from "@pe/host-contracts/agent/subject-ref";
import {
  ActionJournal,
  hostCoreLayer,
  RevitFleet,
  RunRegistry,
  workAuthor,
  WorkRead,
  WorkRoutes,
  WorkWrite,
  writer,
} from "@pe/host-core";
import { FeedDepsNoopLayer } from "@pe/host-core/reads";
import { projectSettingsHomeId, readTier } from "@pe/host-internal/settings-files";
import { commands } from "@pe/product-catalog/actions";
import { peaStanding } from "@pe/product-catalog/contracts";
import { RouteWorkspace } from "@pe/runtime";
import { Context, Effect, Exit, Layer, Scope } from "effect";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, onTestFinished, test } from "vite-plus/test";
import { z } from "zod";
import { createInMemoryTestLayer } from "../../../packages/host-core/tests/in-memory-layer.ts";
import { cellEditor, readCellText } from "../src/cell-edit.ts";
import { createRouteRegistrations } from "../src/catalog/routes.ts";
import { resolveDesktopHostConfig } from "../src/desktop-config.ts";
import { desktopContentStoreLayer } from "../src/local/content-store.ts";
import { hostTimeline } from "../src/reads/work-timeline.ts";
import { settingsFileExecutors } from "../src/settings-file-work.ts";
import { settle } from "./effect-test.ts";

const document = documentKeySchema.parse("cell-edit");
const product = bindWork("plant", document);
const type = uniqueIdSchema.parse("11111111-2222-3333-4444-555555555555-0000abcd");
const flow = { kind: "number", unit: "CFM" } as const;
const plantSheet = {
  draft: true,
  bindings: {
    flows: { home: { at: "parameter", parameter: "Flow" }, domain: flow, per: "subject" },
    note: { home: { at: "local" }, domain: flow, per: "route" },
    low: { home: { at: "local" }, domain: flow, per: "route" },
    high: { home: { at: "local" }, domain: flow, per: "route" },
  },
} as const;
const plantSchema = z
  .strictObject({
    flows: z.record(z.string(), draftCellSchema(z.number().positive())).default({}),
    note: draftCellSchema(z.number()).default({}),
    low: draftCellSchema(z.number()).default({}),
    high: draftCellSchema(z.number()).default({}),
  })
  .refine(
    ({ low, high }) => (low.edit?.value ?? -Infinity) <= (high.edit?.value ?? Infinity),
    "Low is above high",
  );
const local = (cell: string): CellTarget => ({ at: "cell", product: "plant", cell });
const parameter: CellTarget = {
  at: "cell",
  product: "plant",
  cell: "flows",
  subject: subjectCode({ keyKind: "UniqueId", key: type }),
};
const friction: CellTarget = {
  at: "setting",
  tier: "firm",
  owner: "ducts",
  path: ["designFriction"],
};
const sameThirteen = (value: unknown) => JSON.stringify(value) === JSON.stringify({ value: 13 });
const firmAddress = { home: "firm", path: "Settings/ducts.json" } as const;
const firmFile = bindFile(firmAddress);

async function open() {
  const previous = process.env.PE_TOOLS_SHARED_ROOT;
  const firm = join(
    mkdtempSync(join(process.env.PE_TOOLS_PRODUCT_HOME!, "..", "firm-")),
    "Software",
    "Pe.Tools",
  );
  mkdirSync(firm, { recursive: true });
  process.env.PE_TOOLS_SHARED_ROOT = firm;
  const scope = Scope.makeUnsafe();
  onTestFinished(async () => {
    if (previous === undefined) delete process.env.PE_TOOLS_SHARED_ROOT;
    else process.env.PE_TOOLS_SHARED_ROOT = previous;
    await settle(Scope.close(scope, Exit.void));
  });
  const ctx = await settle(
    Layer.buildWithScope(
      hostCoreLayer().pipe(
        Layer.provideMerge(
          Layer.merge(
            createInMemoryTestLayer().layer,
            desktopContentStoreLayer({ config: resolveDesktopHostConfig() }),
          ),
        ),
      ),
      scope,
    ),
  );
  const mint = (person?: string) =>
    settle(
      writer({
        caller: { kind: "human", via: "local", ...(person && { person }) } as never,
        requestId: crypto.randomUUID(),
        readOnly: false,
      }).pipe(Effect.provide(ctx)),
    );
  const workspace = new RouteWorkspace({
    registrations: [
      ...createRouteRegistrations((effect) => settle(effect.pipe(Effect.provide(ctx)))),
      {
        spec: {
          route: "plant",
          title: "Plant",
          description: "Plant",
          scopeKind: "document",
          schema: plantSchema,
        },
        sheet: plantSheet as never,
        admit: async (_doc, patches) =>
          patches.some(({ path, value }) => path[0] === "note" && sameThirteen(value))
            ? { ok: false, kind: "refused", code: "no-scope", agentHint: "Thirteen is taken" }
            : null,
      },
    ],
    workRead: Context.get(ctx, WorkRead),
    workWrite: Context.get(ctx, WorkWrite),
    workRoutes: Context.get(ctx, WorkRoutes),
    run: (effect) => settle(effect.pipe(Effect.provide(FeedDepsNoopLayer))),
  });
  await workspace.ready;
  const models: { projectHome: string }[] = [];
  const edit = cellEditor({
    workspace,
    documents: async () => models,
    admit: async () => null,
    closed: () => null,
  });
  const executors = settingsFileExecutors(Context.get(ctx, RevitFleet), {
    homesServices: ctx,
    workspace,
  });
  const save = async (key: ReturnType<typeof bindFile>) =>
    settle(
      Context.get(ctx, ActionJournal)
        .execute(
          executors["settings.apply"],
          commands["settings.apply"].input.parse({
            work: { key, revision: (await workspace.view(key, "settings"))!.revision },
          }),
          by,
        )
        .pipe(Effect.provide(ctx), Effect.provide(FeedDepsNoopLayer)),
    );
  const run = { thread: "thread-1", turn: "turn-1" };
  await settle(Context.get(ctx, RunRegistry).open(run, [], false));
  const pea = await settle(
    writer({
      caller: { kind: "pea", thread: "thread-1", run } as never,
      requestId: crypto.randomUUID(),
      readOnly: false,
    }).pipe(Effect.provide(ctx)),
  );
  const by = await mint();
  const seen = async (): Promise<WorkHandle[]> => [
    { key: product, revision: (await workspace.view(product, "plant"))?.revision ?? 0 },
    { key: firmFile, revision: (await workspace.view(firmFile, "settings"))?.revision ?? 0 },
  ];
  const request = (edits: CellEditRequest["edits"], handles: WorkHandle[], gestureId = "paste") =>
    ({
      product: "plant",
      edits,
      seen: handles,
      meta: { surface: { kind: "route", id: "plant" }, gestureId },
      label: "Paste 2 cells",
    }) satisfies CellEditRequest;
  const plant = async () => plantSchema.parse((await workspace.view(product, "plant"))?.doc ?? {});
  const settings = async () =>
    settingsRouteState.schema.parse((await workspace.view(firmFile, "settings"))?.doc ?? {});
  const write = Context.get(ctx, WorkWrite);
  return {
    workspace,
    edit,
    by,
    pea,
    mint,
    seen,
    request,
    plant,
    settings,
    save,
    firm,
    models,
    write,
  };
}

test("a paste across a parameter and a firm setting stages together and undoes together", async () => {
  const h = await open();
  const staged = await h.edit(
    h.request(
      [
        { target: parameter, text: "450" },
        { target: friction, text: "0.12" },
      ],
      await h.seen(),
    ),
    h.by,
  );
  expect(staged).toMatchObject({ ok: true, gestureId: "paste" });
  const row = subjectCode({ keyKind: "UniqueId", key: type });
  expect((await h.plant()).flows[row]?.edit?.value).toBe(450);
  const file = await h.settings();
  expect(file.fields["/designFriction"]?.edit?.value).toBe(0.12);
  expect(file.basis).toMatchObject({ file: firmAddress, rawContent: "{}", sha256: null });

  const timeline = hostTimeline(h.workspace, async () => []);
  const author = workAuthor(h.by.caller)!.key;
  const works = timeline.members({ works: [product, firmFile] });
  const undo = (await timeline.read(works, author)).undo!;
  expect(undo).toMatchObject({ label: "Paste 2 cells" });
  const other = await h.mint("someone-else");
  expect((await timeline.read(works, workAuthor(other.caller)!.key)).undo).toBeNull();
  await timeline.step({ works: [product, firmFile], direction: "undo", expected: undo }, h.by);
  expect((await h.plant()).flows[row]?.edit).toBeUndefined();
  expect((await h.settings()).fields["/designFriction"]?.edit).toBeUndefined();
  expect((await timeline.read(works, author)).undo).toBeNull();
});

test("an Undo that one draft refuses restores no draft and says why", async () => {
  const h = await open();
  await h.edit(
    h.request(
      [
        { target: parameter, text: "450" },
        { target: friction, text: "0.12" },
      ],
      await h.seen(),
    ),
    h.by,
  );
  const timeline = hostTimeline(h.workspace, async () => []);
  const works = timeline.members({ works: [product, firmFile] });
  const undo = (await timeline.read(works, workAuthor(h.by.caller)!.key)).undo!;
  const other = await h.mint("someone-else");
  expect(
    await h.edit(h.request([{ target: friction, text: "0.2" }], await h.seen(), "theirs"), other),
  ).toMatchObject({ ok: true });
  const before = await h.seen();
  const row = subjectCode({ keyKind: "UniqueId", key: type });
  const untouched = async () => {
    expect(await h.seen()).toEqual(before);
    expect((await h.plant()).flows[row]?.edit?.value).toBe(450);
    expect((await h.settings()).fields["/designFriction"]?.edit?.value).toBe(0.2);
  };

  expect(
    await timeline.step({ works: [product, firmFile], direction: "undo", expected: undo }, h.by),
  ).toMatchObject({ ok: false, error: "Paste 2 cells was changed elsewhere at r2" });
  await untouched();

  const racing = await settle(
    Effect.result(
      h.write.undoAll(
        [
          { key: product, revisions: [1], expectedRevision: 1 },
          { key: firmFile, revisions: [1], expectedRevision: 2 },
        ],
        h.by,
      ),
    ),
  );
  expect(racing).toMatchObject({
    _tag: "Failure",
    failure: { problem: "work.undo-moved", message: "Paste 2 cells was changed elsewhere at r2" },
  });
  await untouched();
});

test("one stale draft stages nothing and names the cell", async () => {
  const h = await open();
  const handles = await h.seen();
  expect(
    await h.edit(h.request([{ target: friction, value: 0.1 }], handles, "first"), h.by),
  ).toMatchObject({ ok: true });
  const refused = await h.edit(
    h.request(
      [
        { target: parameter, value: 450 },
        { target: friction, value: 0.12 },
      ],
      handles,
    ),
    h.by,
  );
  expect(refused).toMatchObject({ ok: false, code: "stale_revision" });
  expect(!refused.ok && refused.cells.map(({ target }) => cellTargetId(target))).toEqual([
    cellTargetId(friction),
  ]);
  expect((await h.plant()).flows).toEqual({});
  expect((await h.settings()).fields["/designFriction"]?.edit?.value).toBe(0.1);
});

test("a value its declaration refuses stages nothing, at staging", async () => {
  const h = await open();
  const refused = await h.edit(
    h.request(
      [
        { target: parameter, value: 450 },
        { target: friction, value: -1 },
        { target: { ...friction, tier: "user", owner: "nobody" }, value: 1 },
      ],
      await h.seen(),
    ),
    h.by,
  );
  expect(!refused.ok && refused.cells.map(({ target }) => cellTargetId(target))).toEqual([
    cellTargetId(friction),
    cellTargetId({ ...friction, tier: "user", owner: "nobody" }),
  ]);
  expect((await h.plant()).flows).toEqual({});
  const wrong = await h.edit(h.request([{ target: parameter, value: -5 }], await h.seen()), h.by);
  expect(!wrong.ok && wrong.cells.map(({ target }) => target)).toEqual([parameter]);
});

test("a draft the caller never read is refused until they read it", async () => {
  const h = await open();
  const [plantOnly] = await h.seen();
  const unread = await h.edit(
    h.request(
      [
        { target: parameter, text: "450" },
        { target: friction, text: "0.12" },
      ],
      [plantOnly!],
    ),
    h.by,
  );
  expect(unread).toMatchObject({ ok: false });
  expect(!unread.ok && unread.cells).toEqual([
    {
      target: friction,
      reason: "Read the firm ducts settings Work first and send the revision you saw",
    },
  ]);
  expect((await h.plant()).flows).toEqual({});
  expect(await h.seen()).toEqual([plantOnly, { key: firmFile, revision: 0 }]);
});

test("a refusal no single cell explains gives the real reason on every cell of that draft", async () => {
  const h = await open();
  const together = await h.edit(
    h.request(
      [
        { target: local("low"), text: "9" },
        { target: local("high"), text: "3" },
        { target: friction, text: "0.12" },
      ],
      await h.seen(),
    ),
    h.by,
  );
  expect(!together.ok && together.cells).toEqual([
    { target: local("low"), reason: expect.stringContaining("Low is above high") },
    { target: local("high"), reason: expect.stringContaining("Low is above high") },
  ]);
  const admitted = await h.edit(
    h.request([{ target: local("note"), text: "13" }], await h.seen()),
    h.by,
  );
  expect(admitted).toMatchObject({ ok: false, error: "Thirteen is taken" });
  expect(!admitted.ok && admitted.cells).toEqual([
    { target: local("note"), reason: "Thirteen is taken" },
  ]);
  expect(await h.plant()).toMatchObject({ note: {}, low: {}, high: {} });
  expect((await h.seen()).map(({ revision }) => revision)).toEqual([0, 0]);
});

test("one type parameter shown in several rows is one cell", async () => {
  const h = await open();
  const six = Array.from({ length: 6 }, () => ({ target: parameter, text: "300" }));
  expect(await h.edit(h.request(six, await h.seen()), h.by)).toMatchObject({ ok: true });
  expect(Object.keys((await h.plant()).flows)).toEqual([
    subjectCode({ keyKind: "UniqueId", key: type }),
  ]);
  const split = await h.edit(
    h.request(
      [
        { target: parameter, text: "300" },
        { target: parameter, text: "301" },
      ],
      await h.seen(),
    ),
    h.by,
  );
  expect(!split.ok && split.cells).toEqual([
    { target: parameter, reason: "One cell was given two different values" },
  ]);
});

test("measured text typed, pasted or sent by Pea is read once, and a unit is never guessed", async () => {
  const h = await open();
  for (const text of ["450", " 450 ", "4.5e2"])
    expect(readCellText(flow, text, () => true)).toEqual({ value: 450 });
  expect(readCellText(flow, "450 CFM", () => true)).toEqual({ value: 450 });
  expect(readCellText(flow, "450 mm", () => true)).toHaveProperty("refusal");
  expect(readCellText(flow, "", () => true)).toEqual({ clear: true });
  await h.edit(h.request([{ target: local("note"), text: "450" }], await h.seen()), h.by);
  expect((await h.plant()).note.edit?.value).toBe(450);
  const unit = await h.edit(h.request([{ target: friction, text: "0.1 in/100ft" }], []), h.by);
  expect(!unit.ok && unit.cells[0]?.reason).toContain("A value with a unit is read by Revit");
});

test("a setting in the user, project and firm file is staged the same way, basis and all", async () => {
  const h = await open();
  const user = process.env.PE_TOOLS_PRODUCT_HOME!;
  mkdirSync(join(h.firm, "../..", "a", "Pe.Tools"), { recursive: true });
  const project = bindFile({
    home: `project:${projectSettingsHomeId("a")}`,
    path: "Settings/ducts.json",
  });
  const standing = peaStanding("fans")!;
  const pea: CellTarget = { at: "setting", tier: "user", owner: "pea", path: standing.home.path };
  const peaFile = bindFile({ home: "user", path: "Settings/pea.json" });
  const read = () =>
    standing.domain.shape.safeParse(
      (readTier("user", "pea", null).json as { standing?: Record<string, unknown> } | undefined)
        ?.standing?.fans,
    ).data ?? standing.default;
  expect(read()).toBe("stage");

  const closed = await h.edit(
    h.request(
      [{ target: { ...friction, tier: "project" }, text: "0.11" }],
      [{ key: project, revision: 0 }],
    ),
    h.by,
  );
  expect(!closed.ok && closed.cells[0]?.reason).toBe("Open the project's model first");
  h.models.push({ projectHome: "a" });
  const staged = await h.edit(
    h.request(
      [
        { target: pea, text: "apply" },
        { target: { ...friction, tier: "project" }, text: "0.11" },
        { target: friction, text: "0.12" },
      ],
      [project, peaFile, firmFile].map((key) => ({ key, revision: 0 })),
    ),
    h.by,
  );
  expect(staged).toMatchObject({ ok: true });
  for (const [key, field, value] of [
    [peaFile, "/standing/fans", "apply"],
    [project, "/designFriction", 0.11],
    [firmFile, "/designFriction", 0.12],
  ] as const) {
    const doc = settingsRouteState.schema.parse((await h.workspace.view(key, "settings"))?.doc);
    expect(doc.fields[field]?.edit?.value).toBe(value);
    expect(doc.basis).toMatchObject({ rawContent: "{}", sha256: null });
  }

  const refused = await h.edit(
    h.request(
      [
        { target: { ...pea, tier: "firm" }, value: "apply" },
        { target: { ...friction, tier: "user" }, value: 0.1 },
        { target: pea, text: "always" },
      ],
      [],
    ),
    h.by,
  );
  expect(!refused.ok && refused.cells.map(({ reason }) => reason)).toEqual([
    "Pea in fans is not set at the firm tier",
    "Design friction is not set at the user tier",
    '"always" is not a value this cell takes',
  ]);

  expect((await h.save(peaFile)).state).toBe("succeeded");
  expect((await h.save(firmFile)).state).toBe("succeeded");
  expect(read()).toBe("apply");
  expect(JSON.parse(readFileSync(join(user, "Settings", "pea.json"), "utf8"))).toMatchObject({
    standing: { fans: "apply" },
  });
  const file = join(h.firm, "Settings", "ducts.json");
  expect(JSON.parse(readFileSync(file, "utf8")).designFriction).toBe(0.12);

  const elsewhere = JSON.stringify({ designFriction: 0.2 });
  writeFileSync(file, elsewhere);
  expect(
    await h.edit(h.request([{ target: friction, value: 0.3 }], await h.seen(), "after"), h.by),
  ).toMatchObject({ ok: true });
  expect((await h.settings()).basis?.rawContent).toBe(elsewhere);
  expect((await h.save(firmFile)).state).toBe("succeeded");
  expect(JSON.parse(readFileSync(file, "utf8")).designFriction).toBe(0.3);
});

const other = uniqueIdSchema.parse("11111111-2222-3333-4444-555555555555-0000abce");
const second: CellTarget = {
  ...parameter,
  subject: subjectCode({ keyKind: "UniqueId", key: other }),
};
const note = local("note");
const rowOf = (key: typeof type) => subjectCode({ keyKind: "UniqueId", key });

async function proposed() {
  const h = await open();
  const send = async (by: typeof h.by, edits: CellEditRequest["edits"], id: string) => {
    const current = await h.plant();
    const reviewed = edits.map((edit) => {
      if (!("review" in edit) || edit.target.at !== "cell") return edit;
      const held = edit.target.subject ? current.flows[edit.target.subject] : current.note;
      return { ...edit, expectedVersion: cellEditVersion(held!.suggestion!) };
    });
    const answer = await h.edit(h.request(reviewed, await h.seen(), id), by);
    expect(answer, JSON.stringify(answer)).toMatchObject({ ok: true });
  };
  await send(h.by, [{ target: parameter, value: 100 }], "typed");
  await send(
    h.pea,
    [
      { target: parameter, value: 200 },
      { target: second, value: 300 },
      { target: note, value: 7 },
    ],
    "pea-1",
  );
  const edits = async () => {
    const doc = await h.plant();
    return [doc.flows[rowOf(type)], doc.flows[rowOf(other)], doc.note].map(
      (cell) => cell?.suggestion ?? cell?.edit,
    );
  };
  const timeline = hostTimeline(h.workspace, async () => []);
  const undoOf = async (by: typeof h.by) =>
    (await timeline.read([product], workAuthor(by.caller)!.key)).undo;
  const undo = async (by: typeof h.by) =>
    timeline.step({ works: [product], direction: "undo", expected: (await undoOf(by))! }, by);
  const waiting = async () => (await edits()).filter((edit) => unreviewed(edit)).length;
  return { ...h, send, edits, undo, undoOf, waiting };
}

test("Pea's edits wait for review as one group, and accept, reject and undo keep the person's draft", async () => {
  const h = await proposed();
  const group = await h.edits();
  expect(group.map((edit) => [edit?.by, edit?.gesture])).toEqual(
    Array.from({ length: 3 }, () => ["pea", "pea-1"]),
  );
  const typed = (await h.plant()).flows[rowOf(type)]?.edit;
  expect(typed).toMatchObject({ value: 100, by: "human", gesture: "typed" });
  expect(await h.waiting()).toBe(3);

  await h.send(
    h.by,
    [
      { target: second, review: "accept" },
      { target: note, review: "accept" },
    ],
    "accept-2",
  );
  expect(await h.waiting()).toBe(1);
  expect((await h.edits())[1]).toMatchObject({ value: 300, by: "pea", acceptedBy: "human" });
  await h.send(h.by, [{ target: parameter, review: "reject" }], "reject-1");
  expect(await h.waiting()).toBe(0);
  expect((await h.edits())[0]).toEqual(typed);

  await h.undo(h.by);
  expect((await h.edits())[0]).toEqual(group[0]);
  expect(await h.waiting()).toBe(1);
  await h.undo(h.by);
  expect(await h.edits()).toEqual(group);
  expect(await h.waiting()).toBe(3);
});

test("neither author undoes the other's step", async () => {
  const h = await proposed();
  await h.send(h.by, [{ target: second, review: "accept" }], "accept");
  const [mine, peas] = [await h.undoOf(h.by), await h.undoOf(h.pea)];
  expect(mine).not.toEqual(peas);
  expect(peas).toBeNull();
  await h.undo(h.by);
  expect(await h.waiting()).toBe(3);
  expect(await h.undoOf(h.by)).toMatchObject({ label: "Paste 2 cells" });
  await h.undo(h.pea);
  expect((await h.edits()).map((edit) => edit?.value)).toEqual([100, undefined, undefined]);
});

test("a later edit replaces the review, and Pea never loses or reviews anything", async () => {
  const h = await proposed();
  await h.send(h.pea, [{ target: parameter, value: 210 }], "pea-2");
  expect((await h.plant()).flows[rowOf(type)]?.edit).toMatchObject({ value: 100, by: "human" });
  await h.send(h.pea, [{ target: parameter, clear: true }], "pea-3");
  expect((await h.edits())[0]).toMatchObject({ value: 100, by: "human" });

  await h.send(h.by, [{ target: second, review: "accept" }], "accept");
  await h.send(h.pea, [{ target: second, value: 310 }], "pea-4");
  const again = (await h.edits())[1];
  expect(again).toMatchObject({ value: 310 });
  expect((await h.plant()).flows[rowOf(other)]?.edit).toMatchObject({
    value: 300,
    acceptedBy: "human",
  });
  expect(unreviewed(again)).toBe(true);
  expect(again?.acceptedBy).toBeUndefined();
  await h.send(h.by, [{ target: second, value: 305 }], "typed-2");
  expect(Object.keys((await h.edits())[1]!).sort()).toEqual([
    "at",
    "base",
    "by",
    "gesture",
    "value",
  ]);

  const before = await h.seen();
  for (const [by, target, reason] of [
    [h.pea, note, "Only a person reviews what Pea staged"],
    [h.by, second, "Pea has nothing here waiting for review"],
  ] as const)
    expect(
      await h.edit(h.request([{ target, review: "accept" }], await h.seen()), by),
    ).toMatchObject({ ok: false, cells: [{ target, reason }] });
  for (const stamp of ["acceptedBy", "gesture", "asked", "at", "base"])
    expect(
      await h.workspace.write(product, "plant", h.pea, {
        kind: "apply",
        press: null,
        expectedRevision: before[0]!.revision,
        patches: [{ path: ["note", "edit"], value: { value: 9, [stamp]: "human" } }],
      }),
    ).toMatchObject({ ok: false, hint: "Submit the value without host stamps." });
  expect(await h.seen()).toEqual(before);
});

test("a restored checkpoint keeps who proposed and who accepted", async () => {
  const h = await proposed();
  await h.send(h.by, [{ target: second, review: "accept" }], "accept");
  const recorded = await h.plant();
  const kept = await h.edits();
  await h.send(
    h.by,
    [
      { target: second, value: 1 },
      { target: note, clear: true },
    ],
    "later",
  );
  const bare = (edit: { value: number } | null | undefined) => ({ edit: { value: edit!.value } });
  const restored = await h.workspace.write(
    product,
    "plant",
    h.by,
    {
      kind: "apply",
      press: "restore",
      expectedRevision: (await h.seen())[0]!.revision,
      patches: [
        {
          path: ["flows"],
          value: {
            [rowOf(type)]: bare(recorded.flows[rowOf(type)]?.edit),
            [rowOf(other)]: bare(kept[1]),
          },
        },
        { path: ["note"], value: { edit: null } },
      ],
    },
    recorded,
  );
  expect(restored).toMatchObject({ ok: true });
  expect(await h.edits()).toEqual(kept);
  expect(await h.waiting()).toBe(2);
});

test("shared parameter aliases normalize lengths, reject conflicts and review only the exact suggestion", async () => {
  const h = await open();
  const key = parameterValuesWork(document);
  const canonical = {
    ownerKind: "element-type",
    stableTargetId: type,
    parameterId: 11,
    scope: "type",
  } as const;
  const target = { at: "parameter", canonical } as const;
  const observed = {
    elementId: 1,
    uniqueId: type,
    parameterId: 11,
    scope: "type",
    storageType: "Double" as const,
    isReadOnly: false,
    hasValue: true,
    rawValue: "1",
    displayUnit: { specTypeId: "length", symbol: "in" },
  };
  const read = async () => {
    const cell = parameterValuesDocSchema.parse((await h.workspace.view(key, key.route))!.doc)
      .targets[canonicalTargetKey(canonical)];
    return cell?.suggestion ?? cell?.edit;
  };
  const send = async (edits: CellEditRequest["edits"], by = h.by) =>
    h.edit(
      h.request(
        edits,
        [{ key, revision: (await h.workspace.view(key, key.route))!.revision }],
        crypto.randomUUID(),
      ),
      by,
    );
  expect(
    await send(
      ["2' 6\"", "30 in", "762 mm"].map((text) => ({ target, observed, text })),
      h.pea,
    ),
  ).toMatchObject({ ok: true });
  const first = (await read())!;
  expect(first).toMatchObject({ value: { value: "30", unit: "in" }, by: "pea" });
  expect(await send(["31 in", "30 in"].map((text) => ({ target, observed, text })))).toMatchObject({
    ok: false,
    cells: [{ target }],
  });
  expect(await send([{ target, observed, text: "450 CFM" }])).toMatchObject({
    ok: false,
    cells: [{ target }],
  });
  expect(await send([{ target, observed, text: "31 in" }], h.pea)).toMatchObject({ ok: true });
  const latest = (await read())!;
  for (const review of ["accept", "reject"] as const) {
    for (const expectedVersion of [undefined, cellEditVersion(first)])
      expect(await send([{ target, review, expectedVersion }])).toMatchObject({
        ok: false,
        cells: [{ target, reason: expect.stringContaining("suggestion changed") }],
      });
  }
  expect(await read()).toEqual(latest);
  expect(
    await send([{ target, review: "accept", expectedVersion: cellEditVersion(latest) }]),
  ).toMatchObject({ ok: true });
  expect(await read()).toMatchObject({ by: "pea", acceptedBy: "human" });
});

async function numericOwnerFixture() {
  const h = await open();
  const key = parameterValuesWork(document);
  const flowCanon = {
    ownerKind: "element-type",
    stableTargetId: type,
    parameterId: 901,
    scope: "type",
  } as const;
  const qtyCanon = {
    ownerKind: "element",
    stableTargetId: "22222222-2222-3333-4444-555555555555-00000001",
    parameterId: 902,
    scope: "instance",
  } as const;
  const flowObs = {
    documentKey: document,
    elementId: 200,
    uniqueId: flowCanon.stableTargetId,
    parameterId: 901,
    parameterName: "Flow",
    scope: "type" as const,
    storageType: "Double" as const,
    isReadOnly: false,
    hasValue: true,
    rawValue: "500",
    displayValue: "500 CFM",
    displayUnit: {
      specTypeId: "autodesk.spec.aec.hvac:airFlow-2.0.0",
      typeId: "autodesk.unit.unit:cubicFeetPerMinute-1.0.1",
      symbol: "CFM",
    },
  };
  const qtyObs = {
    documentKey: document,
    elementId: 201,
    uniqueId: qtyCanon.stableTargetId,
    parameterId: 902,
    parameterName: "Quantity",
    scope: "instance" as const,
    storageType: "Integer" as const,
    isReadOnly: false,
    hasValue: true,
    rawValue: "4",
    displayValue: "4",
  };
  const editorFor = (code: string) =>
    cellEditor({
      workspace: h.workspace,
      documents: async () => h.models,
      admit: async () => null,
      closed: () => null,
      parameters: async () => ({
        detail: async (edits) => ({
          dryRun: true,
          applied: 0,
          documentKey: document,
          types: [],
          results: edits.map((edit, index) => {
            const current =
              edit.parameterId === 901 || edit.parameterName === "Flow" ? flowObs : qtyObs;
            if (!edit.clear && !String(edit.value ?? "").trim())
              return {
                index,
                ok: false,
                current,
                code: code as never,
                error: `A value is required for ${current.storageType} parameter '${current.parameterName}'.`,
              };
            return { index, ok: true, current };
          }),
        }),
        parse: async ({ text }) => {
          const n = Number(
            String(text)
              .replace(/\s*CFM$/i, "")
              .trim(),
          );
          return Number.isFinite(n)
            ? { ok: true, value: n, text: String(n), refusal: null }
            : { ok: false, value: null, text: null, refusal: "bad" };
        },
      }),
    });

  const rev = async () => (await h.workspace.view(key, key.route))!.revision;
  const flowTarget = { at: "parameter", canonical: flowCanon } as const;
  const qtyTarget = { at: "parameter", canonical: qtyCanon } as const;

  return { h, key, flowCanon, qtyCanon, flowObs, qtyObs, editorFor, rev, flowTarget, qtyTarget };
}

test("W27: numeric empty owner-discovery accepts kebab invalid-value and refuses PascalCase InvalidValue", async () => {
  const { h, key, flowCanon, qtyCanon, flowObs, qtyObs, editorFor, rev, flowTarget, qtyTarget } =
    await numericOwnerFixture();
  const refused = await editorFor("InvalidValue")(
    h.request(
      [{ target: flowTarget, observed: flowObs, text: "450 CFM" }],
      [{ key, revision: await rev() }],
      "w27-bad-code",
    ),
    h.by,
  );
  expect(refused).toMatchObject({
    ok: false,
    kind: "refused",
    cells: [
      {
        target: flowTarget,
        reason: "A value is required for Double parameter 'Flow'.",
      },
    ],
  });

  const staged = await editorFor("invalid-value")(
    h.request(
      [
        { target: flowTarget, observed: flowObs, text: "450 CFM" },
        { target: qtyTarget, observed: qtyObs, text: "6" },
      ],
      [{ key, revision: await rev() }],
      "w27-good-code",
    ),
    h.by,
  );
  expect(staged).toMatchObject({ ok: true });
  const doc = parameterValuesDocSchema.parse((await h.workspace.view(key, key.route))!.doc);
  expect(doc.targets[canonicalTargetKey(flowCanon)]?.edit?.value).toMatchObject({ value: "450" });
  expect(doc.targets[canonicalTargetKey(qtyCanon)]?.edit?.value).toBe("6");
});

test("W23: human value save supersedes Pea proposal or unrelated edit without stale refusal, refuses same-cell human conflict and stale clear/review", async () => {
  const h = await open();
  const key = parameterValuesWork(document);
  const c1 = {
    ownerKind: "element",
    stableTargetId: "u-w23-1",
    parameterId: 21,
    scope: "instance",
  } as const;
  const c2 = {
    ownerKind: "element",
    stableTargetId: "u-w23-2",
    parameterId: 21,
    scope: "instance",
  } as const;
  const t1 = { at: "parameter", canonical: c1 } as const;
  const t2 = { at: "parameter", canonical: c2 } as const;
  const obs = (id: string, raw: string) => ({
    elementId: id === "u-w23-1" ? 1 : 2,
    uniqueId: id,
    parameterId: 21,
    parameterName: "Comments",
    scope: "instance" as const,
    storageType: "String" as const,
    isReadOnly: false,
    hasValue: true,
    rawValue: raw,
    displayValue: raw,
  });
  const doc = async () =>
    parameterValuesDocSchema.parse((await h.workspace.view(key, key.route))!.doc);
  const seen = async () => [{ key, revision: (await h.workspace.view(key, key.route))!.revision }];

  const r0 = await seen();
  expect(
    await h.edit(
      h.request(
        [
          { target: t1, observed: obs("u-w23-1", "a"), text: "PEA-1" },
          { target: t2, observed: obs("u-w23-2", "b"), text: "PEA-2" },
        ],
        r0,
        "pea-prop",
      ),
      h.pea,
    ),
  ).toMatchObject({ ok: true });

  expect(
    await h.edit(
      h.request([{ target: t1, observed: obs("u-w23-1", "a"), text: "HUMAN-1" }], r0, "human-1"),
      h.by,
    ),
  ).toMatchObject({ ok: true });
  const after1 = await doc();
  expect(after1.targets[canonicalTargetKey(c1)]?.edit).toMatchObject({
    by: "human",
    value: "HUMAN-1",
  });
  expect(after1.targets[canonicalTargetKey(c1)]?.suggestion).toBeUndefined();
  expect(after1.targets[canonicalTargetKey(c2)]?.suggestion).toMatchObject({
    by: "pea",
    value: "PEA-2",
  });

  const r2 = await seen();
  expect(
    await h.edit(
      h.request([{ target: t2, observed: obs("u-w23-2", "b"), text: "HUMAN-2" }], r2, "human-2"),
      h.by,
    ),
  ).toMatchObject({ ok: true });
  expect(
    await h.edit(
      h.request([{ target: t1, observed: obs("u-w23-1", "a"), text: "HUMAN-1B" }], r2, "human-1b"),
      h.by,
    ),
  ).toMatchObject({ ok: true });
  expect((await doc()).targets[canonicalTargetKey(c1)]?.edit?.value).toBe("HUMAN-1B");
  expect((await doc()).targets[canonicalTargetKey(c2)]?.edit?.value).toBe("HUMAN-2");

  const r4 = await seen();
  expect(
    await h.edit(
      h.request([{ target: t1, observed: obs("u-w23-1", "a"), text: "COWORKER" }], r4, "coworker"),
      h.by,
    ),
  ).toMatchObject({ ok: true });
  expect(
    await h.edit(
      h.request([{ target: t1, observed: obs("u-w23-1", "a"), text: "LATE-HUMAN" }], r4, "late"),
      h.by,
    ),
  ).toMatchObject({ ok: false, code: "stale_revision", cells: [{ target: t1 }] });
  expect((await doc()).targets[canonicalTargetKey(c1)]?.edit?.value).toBe("COWORKER");

  expect(
    await h.edit(
      h.request([{ target: t2, observed: obs("u-w23-2", "b"), clear: true }], r4, "stale-clear"),
      h.by,
    ),
  ).toMatchObject({ ok: false, code: "stale_revision" });
  expect(
    await h.edit(
      h.request(
        [{ target: t2, observed: obs("u-w23-2", "b"), text: "PEA-STALE" }],
        r4,
        "pea-stale",
      ),
      h.pea,
    ),
  ).toMatchObject({ ok: false, code: "stale_revision" });
});

test("S14: partial human parameter edit stages valid cells and reports bad parsed cell while keeping stale human conflict refusal", async () => {
  const h = await open();
  const key = parameterValuesWork(document);
  const mk = (id: string) =>
    ({ ownerKind: "element", stableTargetId: id, parameterId: 31, scope: "instance" }) as const;
  const c1 = mk("u-p-1");
  const c2 = mk("u-p-2");
  const c3 = mk("u-p-3");
  const t1 = { at: "parameter", canonical: c1 } as const;
  const t2 = { at: "parameter", canonical: c2 } as const;
  const t3 = { at: "parameter", canonical: c3 } as const;
  const obs = (id: string, eid: number) => ({
    elementId: eid,
    uniqueId: id,
    parameterId: 31,
    parameterName: "Flow",
    scope: "instance" as const,
    storageType: "Double" as const,
    isReadOnly: false,
    hasValue: true,
    rawValue: "500",
    displayValue: "500 CFM",
    displayUnit: {
      specTypeId: "autodesk.spec.aec.hvac:airFlow-2.0.0",
      typeId: "autodesk.unit.unit:cubicFeetPerMinute-1.0.1",
      symbol: "CFM",
    },
  });
  const doc = async () =>
    parameterValuesDocSchema.parse((await h.workspace.view(key, key.route))!.doc);
  const seen = async () => [{ key, revision: (await h.workspace.view(key, key.route))!.revision }];

  const r0 = await seen();
  const partialRes = await h.edit(
    {
      ...h.request(
        [
          { target: t1, observed: obs("u-p-1", 1), text: "610 CFM" },
          { target: t2, observed: obs("u-p-2", 2), text: "not-a-flow" },
          { target: t3, observed: obs("u-p-3", 3), text: "630 CFM" },
        ],
        r0,
        "partial-paste",
      ),
      partial: true,
    },
    h.by,
  );
  expect(partialRes).toMatchObject({
    ok: true,
    cells: [{ target: t2, reason: expect.stringContaining("not-a-flow") }],
  });
  const afterPartial = await doc();
  expect(afterPartial.targets[canonicalTargetKey(c1)]?.edit?.value).toMatchObject({ value: "610" });
  expect(afterPartial.targets[canonicalTargetKey(c2)]).toBeUndefined();
  expect(afterPartial.targets[canonicalTargetKey(c3)]?.edit?.value).toMatchObject({ value: "630" });

  const stalePartial = await h.edit(
    {
      ...h.request(
        [
          { target: t1, observed: obs("u-p-1", 1), text: "700 CFM" },
          { target: t2, observed: obs("u-p-2", 2), text: "710 CFM" },
        ],
        r0,
        "stale-partial",
      ),
      partial: true,
    },
    h.by,
  );
  expect(stalePartial).toMatchObject({
    ok: false,
    code: "stale_revision",
    cells: [{ target: t1 }],
  });
  expect((await doc()).targets[canonicalTargetKey(c1)]?.edit?.value).toMatchObject({
    value: "610",
  });

  const rNow = await seen();
  const clearPartial = await h.edit(
    {
      ...h.request(
        [
          { target: t1, observed: obs("u-p-1", 1), clear: true },
          { target: t2, observed: obs("u-p-2", 2), text: "not-a-flow" },
        ],
        rNow,
        "partial-clear-rejected",
      ),
      partial: true,
    },
    h.by,
  );
  expect(clearPartial).toMatchObject({ ok: false, kind: "refused" });
  expect((await doc()).targets[canonicalTargetKey(c1)]?.edit?.value).toMatchObject({
    value: "610",
  });

  const peaPartial = await h.edit(
    {
      ...h.request(
        [
          { target: t2, observed: obs("u-p-2", 2), text: "620 CFM" },
          { target: t3, observed: obs("u-p-3", 3), text: "not-a-flow" },
        ],
        rNow,
        "pea-partial-rejected",
      ),
      partial: true,
    },
    h.pea,
  );
  expect(peaPartial).toMatchObject({ ok: false, kind: "refused" });
  expect((await doc()).targets[canonicalTargetKey(c2)]).toBeUndefined();
});

function gridWork(
  h: Awaited<ReturnType<typeof open>>,
  editor = h.edit,
): Parameters<typeof stageGridEdits>[0] {
  const key = parameterValuesWork(document);
  const view = async () => (await h.workspace.view(key, key.route))!;
  return {
    key,
    doc: undefined,
    async edit(edits, label, options) {
      const result = await editor(
        {
          ...h.request([...edits], [{ key, revision: (await view()).revision }], label),
          ...options,
        },
        h.by,
      );
      return result.ok
        ? { ok: true, revision: (await view()).revision, cells: result.cells }
        : { ok: false, stale: false, error: "refused", cells: result.cells };
    },
  };
}

test("a stale named row blocks the same Type addressed by its canonical owner", async () => {
  const { h, key, flowObs, editorFor, rev, flowTarget } = await numericOwnerFixture();
  const before = await rev();
  const failed = await stageGridEdits(
    gridWork(h, editorFor("invalid-value")),
    [
      {
        target: { at: "parameter", element: type, parameter: "Flow" } as const,
        observed: { ...flowObs, rawValue: "400" },
      },
      { target: flowTarget, observed: flowObs },
    ].map((write, row) => ({
      edit: {
        rowId: String(row),
        columnKey: "flow",
        coord: { row, col: 0 },
        value: "600",
        intent: "value",
      },
      write: { ...write, text: "600" },
    })),
    crypto.randomUUID(),
  );
  expect(failed[0]?.reason).toContain("observed parameter changed");
  expect(
    parameterValuesDocSchema.parse((await h.workspace.view(key, key.route))!.doc).targets,
  ).toEqual({});
  expect(await rev()).toBe(before);
  expect(failed.map((f) => f.rowId)).toEqual(["0", "1"]);
});

test.each([
  ["30", "31"],
  ["bad", "31"],
  ["31", "bad"],
  ["31", "31"],
])("grid paste onto one type: %s then %s", async (first, second) => {
  const h = await open();
  const key = parameterValuesWork(document);
  const view = async () => (await h.workspace.view(key, key.route))!;
  const paste = (values: string[]) =>
    stageGridEdits(
      gridWork(h),
      values.map((value, row) => {
        const parameterId = row < 2 ? 11 : 12;
        const canonical = {
          ownerKind: "element-type",
          stableTargetId: type,
          parameterId,
          scope: "type",
        } as const;
        return {
          edit: {
            rowId: String(row),
            columnKey: "width",
            coord: { row, col: 0 },
            value,
            intent: "value",
          },
          write: {
            target: { at: "parameter", canonical },
            text: value,
            observed: {
              elementId: 1,
              uniqueId: type,
              parameterId,
              scope: "type",
              storageType: "Double",
              isReadOnly: false,
              hasValue: true,
              rawValue: "1",
              displayUnit: { specTypeId: "length", symbol: "in" },
            },
          },
        };
      }),
      crypto.randomUUID(),
    );
  expect(await paste(["20"])).toEqual([]);
  const failed = await paste([first, second, "42"]);
  expect(failed.map((f) => f.rowId)).toEqual(first === second ? [] : ["0", "1"]);
  const entries = Object.values(parameterValuesDocSchema.parse((await view()).doc).targets);
  expect(entries.map((e) => e.edit?.value)).toEqual([
    { value: first === second ? "31" : "20", unit: "in" },
    { value: "42", unit: "in" },
  ]);
});
