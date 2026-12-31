import { runHost, runWork, runCells, runPatch, runAction } from "./run-helpers.ts";
import {
  bindFile,
  canonicalTargetKey,
  parameterValuesWork,
  type WorkKey,
  type WorkHandle,
} from "@pe/host-contracts/agent";
import type { RevitApplyParameterValues } from "@pe/host-contracts/generated";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { expect, onTestFinished, test } from "vite-plus/test";
import { bootHost, DOC_KEY, openMcpSession } from "./action-host.ts";
import { createMockPluginServer, loadBundledPlugin } from "./plugin-harness.ts";
import { bootFans, fanWorld } from "./fans-put-back-world.ts";

const key = parameterValuesWork(DOC_KEY);
const firm = bindFile({ home: "firm", path: "Settings/ducts.json" });
const friction = { at: "setting", tier: "firm", owner: "ducts", path: ["designFriction"] };
const canonical = {
  ownerKind: "element-type",
  scope: "type",
  stableTargetId: "type-ef",
  parameterId: 901,
} as const;
const id = canonicalTargetKey(canonical);
const target = { at: "parameter", canonical };
const alias = (element: string) => ({ at: "parameter", element, parameter: "Flow" });

type Native = RevitApplyParameterValues.Req.Request;

async function headless() {
  const model = {
    raw: "500",
    locked: false,
    writes: [] as Native[],
    parses: [] as string[],
    race: false,
  };
  let file = "";
  const current = () => ({
    documentKey: DOC_KEY,
    elementId: 200,
    uniqueId: canonical.stableTargetId,
    parameterId: 901,
    parameterName: "Flow",
    scope: "type",
    storageType: "Double",
    isReadOnly: model.locked,
    hasValue: true,
    rawValue: model.raw,
    displayUnit: { specTypeId: "airflow", typeId: "CFM", symbol: "CFM" },
  });
  const detail = ({ edits }: Native) => ({
    dryRun: true,
    applied: 0,
    documentKey: DOC_KEY,
    types: [
      {
        uniqueId: canonical.stableTargetId,
        name: "EF",
        affectedCount: 6,
        placedUniqueIds: ["f1", "f2", "f3", "f4", "f5", "f6"],
      },
    ],
    results: edits.map((edit, index) => {
      const cur = current();
      if (!model.locked && !edit.clear && !String(edit.value ?? "").trim())
        return {
          index,
          ok: false,
          current: cur,
          code: "invalid-value",
          error: `A value is required for ${cur.storageType} parameter '${cur.parameterName}'.`,
        };
      return { index, ok: !model.locked, current: cur };
    }),
  });
  const world = fanWorld(
    null,
    {},
    {
      "revit.detail.parameter-values": detail,
      "revit.resolve.unit-value": (req: { text: string; items?: readonly { text: string }[] }) => {
        const parse = (t: string) => {
          model.parses.push(t);
          const value = Number(t.replace(/ CFM$/, ""));
          return Number.isFinite(value)
            ? { ok: true, value }
            : { ok: false, refusal: "Not an airflow" };
        };
        return Array.isArray(req.items)
          ? {
              ok: true,
              value: null,
              text: null,
              refusal: null,
              results: req.items.map((i) => parse(i.text)),
            }
          : parse(req.text);
      },
      "revit.apply.parameter-values": (request: Native) => {
        model.writes.push(request);
        if (model.race) writeFileSync(file, JSON.stringify({ designFriction: 0.22 }));
        const results = request.edits.map((edit, index) => {
          const was = current();
          if (edit.expected?.rawValue !== model.raw || model.locked)
            return { index, ok: false, current: was, error: "Changed" };
          model.raw = edit.value!;
          return { index, ok: true, current: was, kept: current(), canPutBack: true };
        });
        return {
          results,
          documentKey: DOC_KEY,
          dryRun: false,
          applied: results.filter((r) => r.ok).length,
        };
      },
    },
  );
  const open = async (isolatedRoot?: string) => {
    const host = await bootHost({
      isolatedRoot,
      exchange: world.exchange,
      setupHomes: ({ firmHome }) => {
        mkdirSync(join(firmHome, "Settings"), { recursive: true });
        file = join(firmHome, "Settings", "ducts.json");
      },
      mcpSessions: new Map([
        [
          "pea-bearer",
          {
            thread: "work",
            turn: crypto.randomUUID(),
            stopRequested: false,
            ancestors: [],
            initiatingRole: "owner",
          },
        ],
      ]),
    });
    const pea = await openMcpSession(host.baseUrl, { authorization: "Bearer pea-bearer" });
    return { host, pea };
  };
  let h = await open();
  onTestFinished(() => h.host.close());
  const call = async (promise: ReturnType<typeof runHost>, refused = false) => {
    const response = await promise;
    const answer = response.parsed.spilled
      ? JSON.parse(readFileSync(String(response.parsed.path), "utf8"))
      : response.parsed;
    if (refused) {
      expect(
        response.isError ||
          answer.result?.ok === false ||
          ["failed", "incomplete", "refused"].includes(answer.result?.state),
        response.text,
      ).toBe(true);
      return answer;
    }
    expect(answer, response.text).toMatchObject({ status: "succeeded" });
    return answer.result;
  };
  const sql = (route: string) => {
    const db = new DatabaseSync(h.host.dbPath, { readOnly: true });
    try {
      expect(db.prepare("PRAGMA journal_mode").get()).toMatchObject({ journal_mode: "wal" });
      const row = db.prepare("SELECT doc_json FROM subject WHERE kind=?").get(route);
      return row && JSON.parse(String(row.doc_json));
    } finally {
      db.close();
    }
  };
  return {
    model,
    current,
    sql,
    read: () => call(runWork(h.pea, key.route)),
    settings: () => call(runWork(h.pea, "settings", firm)),
    edit: (edits: object[], revision: number, seen: WorkHandle[] = [], refused = false) =>
      call(runCells(h.pea, key.route, revision, { edits, seen, asked: true }), refused),
    sheet: (name: string, input: object = {}, refused = false) =>
      call(runAction(h.pea, "sheet." + name, input), refused),
    receipt: async (id: string) =>
      (await call(runHost(h.pea, "actions.read", { query: { id } })))[0],
    patch: (input: object, revision: number) => call(runPatch(h.pea, key.route, revision, input)),
    undo: async (works: WorkKey[]) => {
      const { value } = await call(
        runHost(h.pea, "reads.value", { body: { read: "work.timeline", args: { works } } }),
      );
      if (!value.undo) return value.refusal.undo;
      return call(
        runHost(h.pea, "work.history", {
          params: { route: key.route },
          query: { target: DOC_KEY },
          body: { direction: "undo", expected: value.undo, works },
        }),
      );
    },
    reopen: async () => {
      const root = h.host.isolatedRoot;
      await h.host.close();
      h = await open(root);
    },
    bytes: () => JSON.parse(readFileSync(file, "utf8")),
  };
}

test("Pea discovers, corrects and writes one type, reopens SQLite and restores only a matching receipt", async () => {
  const h = await headless();
  expect((await h.read()).handle).toEqual({ key, revision: 0 });
  await h.edit(
    [
      { target: alias("f1"), text: "400 CFM" },
      { target: alias("f2"), value: 400 },
      { target: alias("f3"), text: "400 CFM" },
    ],
    0,
  );
  expect(h.model.parses.filter((text) => text === "400 CFM")).toHaveLength(1);
  const staged = await h.read();
  expect(Object.keys(staged.doc.targets)).toEqual([id]);
  expect(staged.doc.targets[id].edit).toMatchObject({
    by: "pea",
    value: { value: "400", unit: "CFM" },
  });
  await h.edit([{ target, text: "450 CFM" }], staged.revision);
  expect(h.model.parses).toContain("450 CFM");
  expect(h.sql(key.route).targets[id].edit.value.value).toBe("450");
  const input = { work: (await h.read()).handle, targets: [id] };
  expect(JSON.stringify(await h.sheet("apply", input, true))).toContain(
    "This write needs a reviewed plan. Run op:sheet.plan with the same input.work, then resend this with that receipt's id as input.previewRef.",
  );
  expect(
    JSON.stringify(await h.sheet("apply", { ...input, previewRef: "not-a-plan" }, true)),
  ).toContain("No intact plan with that id exists for this document. Stage again.");
  const plan = await h.sheet("plan", input);
  expect(plan.result).toMatchObject({
    types: [{ affectedCount: 6 }],
    writes: [{ uniqueId: canonical.stableTargetId }],
  });
  const applied = await h.sheet("apply", { ...input, previewRef: plan.id });
  expect(h.model.writes).toHaveLength(1);
  expect(h.model.raw).toBe("450");
  expect(h.sql(key.route).targets[id].edit).toBeUndefined();
  expect(await h.undo([key])).toContain(`a write (${applied.id}) already consumed it`);
  await h.reopen();
  const written = await h.sheet("written");
  expect(written.result.values).toMatchObject([
    { receipt: applied.id, value: { was: { rawValue: "500" }, wrote: { rawValue: "450" } } },
  ]);
  const values = [{ receipt: applied.id, uniqueId: canonical.stableTargetId, parameterId: 901 }];
  await h.patch(
    { asked: true, patches: [{ path: ["putBack", "edit"], value: { value: { values } } }] },
    (await h.read()).revision,
  );
  const restore = { work: (await h.read()).handle };
  const before = await h.sheet("plan-put-back", restore);
  h.model.raw = "467";
  expect(
    JSON.stringify(await h.sheet("put-back", { ...restore, previewRef: before.id }, true)),
  ).toContain("changed");
  expect(h.model.raw).toBe("467");
  expect(h.model.writes).toHaveLength(1);
  h.model.raw = "450";
  const next = await h.sheet("plan-put-back", restore);
  await h.sheet("put-back", { ...restore, previewRef: next.id });
  expect(h.model.raw).toBe("500");
  expect((await h.sheet("written")).result.values).toEqual([]);
  expect(h.sql(key.route).putBack.edit).toBeUndefined();
}, 90000);

test("J2 Fans preserves an intervening change and only restores the value still held", async () => {
  const world = fanWorld();
  const host = await bootFans(world);
  onTestFinished(() => host.close());
  await host.write(120);
  const written = await host.written();
  world.live["equipment-flow"] = 95;
  const refused = await host.putBack(written);
  expect(refused.error).toContain("changed");
  expect(world.live["equipment-flow"]).toBe(95);
  const restorable = written.filter((row) => row.value.kind === "equipment");
  expect((await host.putBack(restorable)).state).toBe("succeeded");
  expect(world.live).toEqual({ equipment: 0.1, "equipment-flow": 95 });
});

test("J5 mixed paste refuses stale, locked and invalid cells, retains the failed file and undoes just that draft", async () => {
  const h = await headless();
  const edits = [
    { target, text: "450 CFM" },
    { target: friction, value: 0.12 },
  ];
  const seen = (await h.settings()).handle;
  expect(seen).toEqual({ key: firm, revision: 0 });
  for (const [revision, settings] of [
    [0, 1],
    [1, 0],
  ] as const) {
    expect(await h.edit(edits, revision, [{ key: firm, revision: settings }], true)).toMatchObject({
      result: { code: "stale_revision", cells: [{ target: revision ? target : friction }] },
    });
  }
  const stale = { ...h.current(), rawValue: "485" };
  expect(
    await h.edit([{ ...edits[0], observed: stale }, edits[1]!], 0, [seen], true),
  ).toMatchObject({
    result: { cells: [{ target, reason: expect.stringContaining("observed parameter changed") }] },
  });
  h.model.locked = true;
  expect(await h.edit(edits, 0, [seen], true)).toMatchObject({ result: { cells: [{ target }] } });
  h.model.locked = false;
  for (const invalid of [
    [{ target, text: "not airflow" }],
    [
      { target: alias("f1"), text: "410 CFM" },
      { target: alias("f2"), text: "420 CFM" },
    ],
  ]) {
    expect(await h.edit([...invalid, edits[1]!], 0, [seen], true)).toMatchObject({
      result: { ok: false },
    });
  }
  expect(h.sql("settings")).toBeUndefined();
  expect(h.sql(key.route)).toBeUndefined();
  await h.edit(edits, 0, [seen]);
  const settings = { work: (await h.settings()).handle, fields: ["/designFriction"] };
  const input = { work: (await h.read()).handle, settings, targets: [id] };
  expect(h.sql("settings").fields["/designFriction"].edit.gesture).toBe(
    h.sql(key.route).targets[id].edit.gesture,
  );
  const locked = await h.sheet("plan", input);
  h.model.locked = true;
  await h.sheet("apply", { ...input, previewRef: locked.id }, true);
  expect(h.model.writes).toHaveLength(0);
  h.model.locked = false;
  const planned = await h.sheet("plan", input);
  h.model.race = true;
  const failed = await h.sheet("apply", { ...input, previewRef: planned.id }, true);
  expect(failed.result).toMatchObject({
    state: "incomplete",
    result: { parameters: { applied: 1 }, settings: { ok: false, error: expect.any(String) } },
  });
  expect(h.sql(key.route).targets[id].edit).toBeUndefined();
  expect(h.sql("settings").fields["/designFriction"].edit.value).toBe(0.12);
  await h.reopen();
  const receipt = await h.receipt(failed.result.id);
  expect(receipt).toMatchObject({
    state: "incomplete",
    result: { parameters: { applied: 1 }, settings: { ok: false, error: expect.any(String) } },
  });
  expect((await h.sheet("written")).result.values).toMatchObject([{ receipt: failed.result.id }]);
  await h.undo([key, firm]);
  expect(h.sql("settings").fields["/designFriction"]?.edit).toBeUndefined();
  expect(h.sql(key.route).targets[id].edit).toBeUndefined();
  expect(h.model.raw).toBe("450");
  expect(h.bytes()).toEqual({ designFriction: 0.22 });
}, 90000);

test("mixed apply saves only the selected firm fields and retires the confirmed cells", async () => {
  const h = await headless();
  await h.edit(
    [
      { target, text: "450 CFM" },
      { target: friction, value: 0.12 },
      { target: { ...friction, path: ["parameters", "label"] }, value: "Equipment" },
    ],
    0,
    [(await h.settings()).handle],
  );
  const settings = { work: (await h.settings()).handle, fields: ["/designFriction"] };
  const input = { work: (await h.read()).handle, settings, targets: [id] };
  const planned = await h.sheet("plan", input);
  expect(await h.sheet("apply", { ...input, previewRef: planned.id })).toMatchObject({
    state: "succeeded",
    result: { parameters: { applied: 1 }, settings: { ok: true } },
  });
  expect(h.bytes()).toMatchObject({ designFriction: 0.12 });
  expect(h.bytes().parameters).toBeUndefined();
  expect(h.sql(key.route).targets[id].edit).toBeUndefined();
  const { fields } = h.sql("settings");
  expect(fields["/designFriction"].edit).toBeUndefined();
  expect(fields["/parameters/label"].edit.value).toBe("Equipment");
}, 60000);

async function bundledPea() {
  const plugin = await loadBundledPlugin();
  const server = createMockPluginServer(() => ({ kind: "absent" }));
  server.mcpSessions.set("pea-bearer", {
    thread: "work",
    turn: crypto.randomUUID(),
    stopRequested: false,
    ancestors: [],
    initiatingRole: "owner",
  });
  await plugin.default(server.host);
  onTestFinished(() => server.closeAll());
  const { port, base } = await server.listen();
  server.fireListening(port);
  return openMcpSession(base, { authorization: "Bearer pea-bearer" });
}

test("the built Pea plugin renders a PDF page as PNG evidence", async () => {
  const pea = await bundledPea();
  const path = join(
    import.meta.dirname,
    "../../../products/ducts/domain/src/fixtures/catalogs/price-lbp/lbp.pdf",
  );
  const page = await pea.callTool("look", { kind: "pdf", path, page: 1 });
  expect(page.parsed, page.text).toMatchObject({
    mimeType: "image/png",
    sourceLabel: "lbp.pdf#page=1",
  });
  expect(readFileSync(String(page.parsed.blobPath)).subarray(0, 8).toString("hex")).toBe(
    "89504e470d0a1a0a",
  );
});

test("Pea finds and runs the straight-duct solver without Revit", async () => {
  const pea = await bundledPea();
  const query = "What is the pressure drop in 100 feet of 18 by 12 galvanized duct at 1500 cfm?";
  const card = "skill:general/calc-duct-pressure-drop";
  expect((await pea.callTool("find", { query })).text).toContain(card);
  const skill = await pea.callTool("find", { card });
  expect(skill.text).toMatch(/card:\s*["']ducts["']/);
  expect(skill.text).toContain("@pe/ducts");
  const api = await pea.callTool("find", { card: "ducts" });
  expect(api.text).toContain("solve(");
  const run = await pea.callTool("run", {
    language: "ts",
    source: `import { solve, GALVANIZED_STEEL_ROUGHNESS } from "@pe/ducts";
      export default () => solve({shape:"rect", a:18, b:12, cfm:1500, length:100, density:0.075, roughness:GALVANIZED_STEEL_ROUGHNESS})`,
  });
  expect(run.parsed, run.text).toMatchObject({
    status: "succeeded",
    result: { velocity: 1000, loss: expect.closeTo(0.09613, 5) },
  });
});

test("the built Pea plugin discovers, stages and reads back shared Work without a web route", async () => {
  const pea = await bundledPea();
  const found = await pea.callTool("find", { query: "edit shared work" });
  expect(found.text).toContain("edit-shared-work");
  const edited = await runCells(pea, key.route, 0, {
    edits: [{ target, value: { value: "410", unit: "CFM" } }],
  });
  expect(edited.parsed, edited.text).toMatchObject({ status: "succeeded", result: { ok: true } });
  const read = await runWork(pea, key.route);
  expect(read.parsed, read.text).toMatchObject({
    status: "succeeded",
    result: {
      doc: {
        targets: { [id]: { suggestion: { by: "pea", value: { value: "410", unit: "CFM" } } } },
      },
    },
  });
}, 60000);
