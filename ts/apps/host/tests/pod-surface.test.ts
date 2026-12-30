import { runAction } from "./run-helpers.ts";
import homes from "../../../packages/host-core/tests/project-home-answers.json" with { type: "json" };
import { gestures, openBrowser } from "@pe/browser";
import { canonicalTargetKey, decisionKey, parameterValuesWork } from "@pe/host-contracts/agent";
import type { RevitApplyParameterValues } from "@pe/host-contracts/generated";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { expect, onTestFinished, test } from "vite-plus/test";
import { bootHost, DOC_KEY, SESSION_ID, rawHttp, openMcpSession } from "./action-host.ts";
import { fanWorld } from "./fans-put-back-world.ts";

const type = {
  ownerKind: "element-type",
  scope: "type",
  stableTargetId: "fan-type",
  parameterId: 10,
} as const;
const instance = {
  ownerKind: "element",
  scope: "instance",
  stableTargetId: "fan",
  parameterId: 11,
} as const;
const typeId = canonicalTargetKey(type);
const instanceId = canonicalTargetKey(instance);
type Request = RevitApplyParameterValues.Req.Request;

test("a Pod uses the built Page UI and shared document Work through write and restore", async () => {
  const values = new Map([
    [10, "A"],
    [11, "EF-1"],
  ]);
  let locked = false;
  const observe = (id: number) => {
    const owner = id === 10 ? type : instance;
    return {
      documentKey: DOC_KEY,
      elementId: id + 100,
      uniqueId: owner.stableTargetId,
      parameterId: id,
      parameterName: "Mark",
      scope: owner.scope,
      storageType: "String",
      isReadOnly: locked && id === 11,
      hasValue: true,
      rawValue: values.get(id),
    };
  };
  const { exchange } = fanWorld(
    null,
    {},
    {
      "project.home.get": () => homes.bound,
      "revit.detail.parameter-values": ({ edits }: Request) => ({
        dryRun: true,
        applied: 0,
        documentKey: DOC_KEY,
        results: edits.map(({ parameterId }, index) => ({
          index,
          ok: true,
          current: observe(parameterId!),
        })),
      }),
      "revit.apply.parameter-values": ({ edits }: Request) => ({
        dryRun: false,
        applied: edits.length,
        documentKey: DOC_KEY,
        results: edits.map(({ parameterId, value, expected }, index) => {
          const current = observe(parameterId!);
          expect(expected?.rawValue).toBe(current.rawValue);
          values.set(parameterId!, value!);
          return { index, ok: true, current, kept: observe(parameterId!), canPutBack: true };
        }),
      }),
    },
  );
  const host = await bootHost({
    exchange,
    asksProjectHome: true,
    mcpSessions: new Map([
      [
        "pea-bearer",
        {
          thread: "pod-surface",
          turn: crypto.randomUUID(),
          stopRequested: false,
          ancestors: [],
          initiatingRole: "owner",
        },
      ],
    ]),
    setupHomes: ({ userHome, isolatedRoot }) => {
      mkdirSync(join(isolatedRoot, "shared-drive", homes.bound.path), { recursive: true });
      const pod = join(userHome, "Pods", "probe");
      const folder = join(pod, "pages", "table");
      mkdirSync(folder, { recursive: true });
      writeFileSync(
        join(pod, "pod.json"),
        JSON.stringify({
          schemaVersion: 2,
          id: "probe",
          name: "Probe",
          version: "1.0.0",
          entrypoints: [],
        }),
      );
      writeFileSync(
        join(folder, "index.html"),
        `<!doctype html><title>Probe</title>
        <script src="/pages/pe.js"></script><div id="grid"></div>`,
      );
    },
  });
  onTestFinished(() => host.close());
  const db = new DatabaseSync(host.dbPath, { readOnly: true });
  onTestFinished(() => db.close());
  const stored = () => {
    const row = db.prepare("SELECT doc_json FROM subject WHERE kind=?").get("parameter-values");
    return JSON.parse(String(row?.doc_json));
  };
  const browser = await openBrowser({ mode: "headless" });
  onTestFinished(() => browser.close());
  const page = await browser.page();
  await page.send("Page.navigate", {
    url: `${host.baseUrl}/pages/probe--table/?target=${DOC_KEY}&session=${SESSION_ID}&surface=revit-strip`,
  });
  await expect
    .poll(() => page.evaluate(() => "pe" in window || document.body?.innerText))
    .toBe(true);
  const run = async (expression: string) => {
    const answer = await page.send("Runtime.evaluate", {
      expression: `(async () => ${expression})()`,
      awaitPromise: true,
      returnByValue: true,
    });
    if (answer.exceptionDetails)
      throw Error(answer.exceptionDetails.exception?.description ?? expression);
    return answer.result.value;
  };
  const exports = [
    "Grid",
    "gridRefusalOf",
    "fromTsv",
    "toTsv",
    "OutcomeLine",
    "Empty",
    "Popover",
    "List",
    "useCollection",
    "useCallback",
    "useMemo",
    "useRef",
    "useSyncExternalStore",
    "cellEditVersion",
    "detectCitationDiscrepancies",
  ];
  expect(
    await run(`{
    const ui = await pe.uiReady;
    ui.createRoot(document.getElementById("grid")).render(ui.h(ui.Grid, {
      columns: [{ key: "mark", label: "Mark", width: 120 }], rows: ["EF-1"],
      getRowId: row => row, getCell: row => ({ value: row, editable: true }), height: 100,
      onCommit: edits => p.edit(edits.map(({value}) => ({target:instance, text:value}))),
    }));
    return ${JSON.stringify(exports)}.filter(name => typeof ui[name] !== "function");
  }`),
  ).toEqual([]);
  await expect
    .poll(() => run(`document.querySelector('[role="gridcell"]')?.textContent`))
    .toBe("EF-1");
  expect(await run('getComputedStyle(document.querySelector(".pe-grid")).display')).toBe("flex");
  expect(
    await run(`{
    window.changes = [];
    window.p = await pe.parameters({ onChange: work => changes.push(work.revision) });
    window.first = p.handle;
    window.type = ${JSON.stringify(type)};
    window.instance = ${JSON.stringify(instance)};
    window.peer = await pe.parameters();
    window.unsubscribe = peer.subscribe(work => window.notified = work.revision);
    return first;
  }`),
  ).toEqual({ key: parameterValuesWork(DOC_KEY), revision: 0 });
  const pair = '[{ target: type, text: "B" }, { target: instance, value: "EF-2" }]';
  locked = true;
  expect(await run(`p.edit(${pair})`)).toMatchObject({
    ok: false,
    refused: [{ target: { canonical: instance }, reason: expect.stringContaining("read-only") }],
  });
  locked = false;
  expect(await run('p.edit([{target:type,value:"X"},{target:type,value:"Y"}])')).toMatchObject({
    ok: false,
    refused: [{ reason: expect.stringContaining("different values") }],
  });
  expect(await run("p.revision")).toBe(0);
  expect(await run(`p.edit(${pair}, "Edit marks")`)).toMatchObject({ ok: true });
  await expect.poll(() => run("window.notified")).toBe(1);
  expect(await run("changes")).toEqual([0, 1]);
  expect(stored().targets).toMatchObject({
    [typeId]: { edit: { by: "human", value: "B" } },
    [instanceId]: { edit: { by: "human", value: "EF-2" } },
  });
  expect(
    await run('p.stage([{target:type, clear:true}, {target:instance, drop:true}], "Stale", first)'),
  ).toMatchObject({
    ok: false,
    code: "stale_revision",
    refused: [{ target: { canonical: type } }, { target: { canonical: instance } }],
  });
  expect(await run("p.targets")).toEqual(stored().targets);
  expect(await run("p.timeline()")).toMatchObject({ undo: { label: "Edit marks" } });
  expect(await run("p.undo()")).toMatchObject({ ok: true });
  expect(stored().targets).toEqual({});
  expect(await run("p.redo()")).toMatchObject({ ok: true });
  expect(stored().targets[typeId].edit.value).toBe("B");
  expect(
    await run(`window.plan = await p.plan({targets:[${JSON.stringify(typeId)}]})`),
  ).toMatchObject({
    previewOnly: true,
    previewRef: expect.any(String),
    writes: [{ uniqueId: type.stableTargetId }],
  });
  expect(values.get(10)).toBe("A");
  expect(await run("p.apply(plan)")).toMatchObject({ previewOnly: false, applied: 1 });
  expect(values.get(10)).toBe("B");
  expect(stored().targets[typeId].edit).toBeUndefined();
  expect(stored().targets[instanceId].edit.value).toBe("EF-2");
  expect(await run("window.written = await p.written()")).toMatchObject({
    values: [{ value: { was: { rawValue: "A" }, wrote: { rawValue: "B" } } }],
  });
  expect(await run("window.restore = await p.planPutBack(written)")).toMatchObject({
    previewOnly: true,
    previewRef: expect.any(String),
  });
  expect(await run("p.putBack(restore)")).toMatchObject({ value: { values: [{ putBack: true }] } });
  expect(values.get(10)).toBe("A");
  expect(stored().putBack.edit).toBeUndefined();
  expect(await run("p.written()")).toEqual({ values: [] });
  expect(
    await run("p.edit([{target:type, clear:true}, {target:instance, drop:true}])"),
  ).toMatchObject({ ok: true });
  expect(stored().targets[typeId].edit.delete).toBe(true);
  expect(stored().targets[instanceId].edit).toBeNull();

  const headers = { authorization: "Bearer pea-bearer", "content-type": "application/json" };
  const proposed = await rawHttp(host.baseUrl + "/pe/cells/edit", {
    method: "POST",
    headers,
    body: JSON.stringify({
      seen: [await run("p.handle")],
      edits: [type, instance].map((canonical) => ({
        target: { at: "parameter", canonical },
        value: "Proposed",
      })),
      meta: { surface: { kind: "route", id: "parameter-values" }, gestureId: crypto.randomUUID() },
    }),
  });
  expect(JSON.parse(proposed.text)).toMatchObject({ ok: true });
  await expect
    .poll(() => run("Object.values(p.targets).every(row => row.suggestion?.by === 'pea')"))
    .toBe(true);
  expect(
    await run(`p.edit(Object.values(p.targets).map(({target, suggestion}) => ({
    target, expectedVersion: pe.ui.cellEditVersion(suggestion), review: target.scope === "type" ? "accept" : "reject",
  })))`),
  ).toMatchObject({ ok: true });
  expect(stored().targets[typeId].edit).toMatchObject({
    by: "pea",
    acceptedBy: "human",
    value: "Proposed",
  });
  expect(stored().targets[instanceId].edit).toBeNull();

  const pea = await openMcpSession(host.baseUrl, headers);
  const rec = await runAction(pea, "decisions.record", {
    decision: {
      kind: "value",
      key: decisionKey({ product: "probe", cell: "Mark", subject: "UniqueId:fan-type" }),
      label: "Mark",
      value: "B",
      why: "Schedule",
      citations: [{ text: "Fan B", label: "Schedule" }],
    },
    saw: [],
  });
  expect(rec.parsed, rec.text).toMatchObject({
    status: "succeeded",
    result: { state: "succeeded" },
  });
  expect(
    await run(`{
    const { decisions } = await p.evidence();
    const [citation] = decisions[0].waiting.decision.citations;
    const response = await fetch(p.citationUrl(citation));
    return response.text();
  }`),
  ).toBe("Fan B");
  await run("{ unsubscribe(); peer.dispose(); }");
  const input = gestures(page);
  expect(await input.click('[role="gridcell"]')).toMatchObject({ outcome: "done" });
  await input.press("7");
  await input.press("Enter");
  await expect.poll(() => stored().targets[instanceId].edit?.value).toBe("7");
  await run("p.dispose()");
});
