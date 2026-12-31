import { gestures, openBrowser } from "@pe/browser";
import {
  canonicalTargetKey,
  type ParameterValuesDoc,
  type WorkHandle,
} from "@pe/host-contracts/agent";
import type { RevitApplyParameterValues } from "@pe/host-contracts/generated";
import { randomUUID } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { expect, onTestFinished, test } from "vite-plus/test";
import { webClient } from "../../../scripts/web-paths.ts";
import { HOST_CONTRACT_VERSION } from "../src/build-stamp.ts";
import { resolveDesktopHostConfig } from "../src/desktop-config.ts";
import { bootHost, DOC_KEY, jsonReply, openMcpSession } from "./action-host.ts";
import { settle } from "./effect-test.ts";
import { runAction, runCells, runWork } from "./run-helpers.ts";
import { wrote } from "./write-record.ts";

const CFM_UNIT = {
  specTypeId: "autodesk.spec.aec.hvac:airFlow-2.0.0",
  typeId: "autodesk.unit.unit:cubicFeetPerMinute-1.0.1",
  symbol: "CFM",
};

const EF1_COMMENTS = {
  ownerKind: "element" as const,
  scope: "instance" as const,
  stableTargetId: "f1",
  parameterId: 802,
};
const EF2_COMMENTS = {
  ownerKind: "element" as const,
  scope: "instance" as const,
  stableTargetId: "f2",
  parameterId: 802,
};
const FAN_FLOW = {
  ownerKind: "element-type" as const,
  scope: "type" as const,
  stableTargetId: "type-ef",
  parameterId: 901,
};
const FAN_MODEL = {
  ownerKind: "element-type" as const,
  scope: "type" as const,
  stableTargetId: "type-ef",
  parameterId: 902,
};

const EF1_COMMENTS_KEY = canonicalTargetKey(EF1_COMMENTS);
const EF2_COMMENTS_KEY = canonicalTargetKey(EF2_COMMENTS);
const FAN_FLOW_KEY = canonicalTargetKey(FAN_FLOW);
const FAN_MODEL_KEY = canonicalTargetKey(FAN_MODEL);

type NativeApply = RevitApplyParameterValues.Req.Request;

function assertWebBuilt() {
  const owner = join(webClient, "pe-web-build.json");
  expect(
    existsSync(owner) && (JSON.parse(readFileSync(owner, "utf8")) as { service: string }).service,
    `Run 'PE_WEB_CHECKOUT_HOST=1 pnpm --dir ts --filter @pe/web build' first (${webClient})`,
  ).toBe(resolveDesktopHostConfig().serviceName);
}

function createSharedTypeScheduleWorld() {
  const model = {
    flow: "500",
    modelName: "M-500",
    comments: { f1: "Init-1", f2: "Init-2" } as Record<string, string>,
    writes: [] as NativeApply[],
  };
  const fans = [
    { rowNumber: 1, elementId: 101, uniqueId: "f1", mark: "EF-1" },
    { rowNumber: 2, elementId: 102, uniqueId: "f2", mark: "EF-2" },
  ];

  const commentsTarget = (uid: string) => {
    const fan = fans.find((f) => f.uniqueId === uid)!;
    const raw = model.comments[uid]!;
    return {
      documentKey: DOC_KEY,
      elementId: fan.elementId,
      uniqueId: fan.uniqueId,
      elementLabel: fan.mark,
      parameterId: 802,
      parameterName: "Comments",
      scope: "instance" as const,
      storageType: "String" as const,
      isReadOnly: false,
      readOnlyReason: null as string | null,
      hasValue: true,
      rawValue: raw,
      displayValue: raw,
    };
  };
  const flowTarget = () => ({
    documentKey: DOC_KEY,
    elementId: 200,
    uniqueId: FAN_FLOW.stableTargetId,
    elementLabel: "EF",
    parameterId: FAN_FLOW.parameterId,
    parameterName: "Flow",
    scope: "type" as const,
    storageType: "Double" as const,
    isReadOnly: false,
    readOnlyReason: null as string | null,
    hasValue: true,
    rawValue: model.flow,
    displayValue: `${model.flow} CFM`,
    displayUnit: CFM_UNIT,
  });
  const modelTarget = () => ({
    documentKey: DOC_KEY,
    elementId: 200,
    uniqueId: FAN_MODEL.stableTargetId,
    elementLabel: "EF",
    parameterId: FAN_MODEL.parameterId,
    parameterName: "Model",
    scope: "type" as const,
    storageType: "String" as const,
    isReadOnly: false,
    readOnlyReason: null as string | null,
    hasValue: true,
    rawValue: model.modelName,
    displayValue: model.modelName,
  });

  const targetFor = (uid?: string | null, paramId?: number | null) => {
    if (paramId === 802 && uid && uid in model.comments) return commentsTarget(uid);
    if (paramId === 902) return modelTarget();
    return flowTarget();
  };

  const exchange = (_session: string, request: { body?: string }) => {
    const {
      requestId = randomUUID(),
      key,
      body: payload = {},
      target,
      via,
    } = JSON.parse(request.body || "{}");
    const ok = (result: unknown, mutates = false) =>
      jsonReply({
        requestId,
        key,
        verdict: "ok",
        ranOn: target,
        ...(mutates && { touched: wrote(["Edit"], { modified: [101, 102, 200] }) }),
        result,
      });
    if (key === "host.ops.catalog") {
      return ok({
        hostContractVersion: HOST_CONTRACT_VERSION,
        keys: [
          "host.ops.catalog",
          "revit.catalog.schedules",
          "revit.detail.schedules",
          "revit.detail.parameter-values",
          "revit.resolve.unit-value",
          "revit.apply.parameter-values",
        ],
      });
    }
    if (key === "revit.catalog.schedules") {
      return ok({
        documentTitle: "Clinic",
        entries: [
          {
            scheduleId: 501,
            scheduleUniqueId: "sched-fans",
            name: "Fans Schedule",
            categoryName: "Mechanical Equipment",
            visibleBodyRowCount: fans.length,
            isPlacedOnSheet: true,
            isTemplate: false,
          },
        ],
      });
    }
    if (key === "revit.detail.schedules") {
      return ok({
        documentTitle: "Clinic",
        entries: [
          {
            scheduleId: 501,
            scheduleUniqueId: "sched-fans",
            scheduleName: "Fans Schedule",
            columns: [
              { columnNumber: 0, headerText: "Mark", fieldName: "Mark" },
              { columnNumber: 1, headerText: "Comments", fieldName: "Comments" },
              { columnNumber: 2, headerText: "Flow", fieldName: "Flow" },
              { columnNumber: 3, headerText: "Model", fieldName: "Model" },
            ],
            rows: fans.map((fan) => {
              const comm = commentsTarget(fan.uniqueId);
              const flow = flowTarget();
              const mod = modelTarget();
              return {
                rowNumber: fan.rowNumber,
                kind: "Data",
                values: [fan.mark, comm.displayValue, flow.displayValue, mod.displayValue],
                subjectIds: [fan.elementId],
                bindings: [
                  {
                    columnNumber: 0,
                    targetElementIds: [fan.elementId],
                    parameterName: "Mark",
                    parameterId: 801,
                    storageType: "String",
                    rawValue: fan.mark,
                    displayValue: fan.mark,
                    isTypeParameter: false,
                    isEditable: false,
                    blocker: "ReadOnly",
                    targets: [
                      {
                        documentKey: DOC_KEY,
                        elementId: fan.elementId,
                        uniqueId: fan.uniqueId,
                        elementLabel: fan.mark,
                        parameterId: 801,
                        parameterName: "Mark",
                        scope: "instance",
                        storageType: "String",
                        isReadOnly: true,
                        hasValue: true,
                        rawValue: fan.mark,
                        displayValue: fan.mark,
                      },
                    ],
                  },
                  {
                    columnNumber: 1,
                    targetElementIds: [fan.elementId],
                    parameterName: "Comments",
                    parameterId: 802,
                    storageType: "String",
                    rawValue: comm.rawValue,
                    displayValue: comm.displayValue,
                    isTypeParameter: false,
                    isEditable: true,
                    blocker: "None",
                    targets: [comm],
                  },
                  {
                    columnNumber: 2,
                    targetElementIds: [200],
                    parameterName: "Flow",
                    parameterId: 901,
                    storageType: "Double",
                    rawValue: flow.rawValue,
                    displayValue: flow.displayValue,
                    isTypeParameter: true,
                    isEditable: true,
                    blocker: "None",
                    targets: [flow],
                    displayUnit: CFM_UNIT,
                  },
                  {
                    columnNumber: 3,
                    targetElementIds: [200],
                    parameterName: "Model",
                    parameterId: 902,
                    storageType: "String",
                    rawValue: mod.rawValue,
                    displayValue: mod.displayValue,
                    isTypeParameter: true,
                    isEditable: true,
                    blocker: "None",
                    targets: [mod],
                  },
                ],
              };
            }),
          },
        ],
      });
    }
    if (key === "revit.resolve.unit-value") {
      const parse = (t: string) => {
        const num = Number(t.trim().replace(/\s*CFM$/i, ""));
        return Number.isFinite(num)
          ? { ok: true, value: num }
          : { ok: false, refusal: "Not a valid flow" };
      };
      const req = payload as { text?: string; items?: readonly { text: string }[] };
      return ok(
        Array.isArray(req.items)
          ? {
              ok: true,
              value: null,
              text: null,
              refusal: null,
              results: req.items.map((i) => parse(i.text)),
            }
          : parse(String(req.text ?? "")),
      );
    }
    if (key === "revit.detail.parameter-values") {
      if (!via)
        return jsonReply(
          { requestId, key, verdict: "failed", code: "InvalidRequest", detail: "internal" },
          400,
        );
      const { edits } = payload as NativeApply;
      return ok({
        dryRun: true,
        applied: 0,
        documentKey: DOC_KEY,
        types: edits.some((e) => e.uniqueId === FAN_FLOW.stableTargetId)
          ? [
              {
                uniqueId: FAN_FLOW.stableTargetId,
                name: "EF",
                affectedCount: 2,
                placedUniqueIds: fans.map((f) => f.uniqueId),
              },
            ]
          : [],
        results: edits.map((edit, index) => {
          const cur = targetFor(edit.uniqueId, edit.parameterId);
          return { index, ok: true, current: cur };
        }),
      });
    }
    if (key === "revit.apply.parameter-values") {
      const req = payload as NativeApply;
      model.writes.push(req);
      const results = req.edits.map((edit, index) => {
        const was = targetFor(edit.uniqueId, edit.parameterId);
        if (edit.expected?.rawValue !== was.rawValue)
          return { index, ok: false, current: was, error: "Changed in Revit" };
        if (edit.parameterId === 802 && edit.uniqueId) model.comments[edit.uniqueId] = edit.value!;
        else if (edit.parameterId === 902) model.modelName = edit.value!;
        else model.flow = edit.value!;
        return {
          index,
          ok: true,
          current: was,
          kept: targetFor(edit.uniqueId, edit.parameterId),
          canPutBack: true,
        };
      });
      return ok(
        {
          dryRun: false,
          documentKey: DOC_KEY,
          applied: results.filter((r) => r.ok).length,
          results,
        },
        true,
      );
    }
    return jsonReply(
      { requestId, key, verdict: "failed", code: "Unavailable", detail: String(key) },
      409,
    );
  };

  return { model, exchange };
}

async function openTableHost(world: ReturnType<typeof createSharedTypeScheduleWorld>) {
  const host = await bootHost({
    webRoot: webClient,
    exchange: world.exchange,
    mcpSessions: new Map([
      [
        "pea-bearer",
        {
          thread: "work",
          turn: randomUUID(),
          stopRequested: false,
          ancestors: [],
          initiatingRole: "owner",
        },
      ],
    ]),
  });
  onTestFinished(() => host.close());
  const pea = await openMcpSession(host.baseUrl, { authorization: "Bearer pea-bearer" });
  const browser = await openBrowser({ mode: "headless" });
  onTestFinished(() => browser.close());
  const page = await browser.page();
  await page.send("Page.enable");
  await page.send("Emulation.setDeviceMetricsOverride", {
    width: 1440,
    height: 960,
    deviceScaleFactor: 1,
    mobile: false,
  });
  const input = gestures(page);
  const bodyText = () => page.evaluate(() => document.body.innerText.replace(/\s+/g, " "));
  const cellState = (coord: string) =>
    page.evaluate((c) => {
      const el = document.querySelector<HTMLElement>(`[data-grid-cell="${c}"]`);
      if (!el) return null;
      return {
        value: el.querySelector(".pe-grid-cell-value")?.textContent ?? null,
        prior: el.querySelector(".pe-grid-cell-prior")?.textContent ?? null,
        staged: el.dataset.staged ?? null,
        proposal: "proposal" in el.dataset,
        tone: el.dataset.tone ?? null,
      };
    }, coord);
  const paste = async (coord: string, tsv: string) => {
    await expect
      .poll(() => input.click(`[data-grid-cell="${coord}"]`))
      .toMatchObject({ outcome: "done" });
    await page.evaluate((text) => {
      const target = document.activeElement ?? document.querySelector('[role="grid"]')!;
      const dt = new DataTransfer();
      dt.setData("text/plain", text);
      target.dispatchEvent(
        new ClipboardEvent("paste", { clipboardData: dt, bubbles: true, cancelable: true }),
      );
      return true;
    }, tsv);
  };
  const paramWork = async () => {
    const read = await runWork(pea, "parameter-values");
    const answer = read.parsed.spilled
      ? JSON.parse(readFileSync(String(read.parsed.path), "utf8"))
      : read.parsed;
    expect(answer, read.text).toMatchObject({ status: "succeeded" });
    return answer.result as { doc: ParameterValuesDoc; handle: WorkHandle };
  };
  const latestReceipt = async (key: string) => {
    const receipts = await settle(host.journal.read({ document: DOC_KEY }));
    return receipts.find((r) => r.key === key);
  };
  return { host, pea, page, input, bodyText, cellState, paste, paramWork, latestReceipt };
}

test("Chromium: waiting suggestion on shared Type does not block person's edits on same row and same Type, survives write and undo, then writes after accept", async () => {
  assertWebBuilt();
  const world = createSharedTypeScheduleWorld();
  const { host, pea, page, input, bodyText, cellState, paste, paramWork, latestReceipt } =
    await openTableHost(world);

  await page.send("Page.navigate", { url: `${host.baseUrl}/schedules?target=${DOC_KEY}` });
  await expect.poll(bodyText).toContain("2/2");
  await expect.poll(() => cellState("0:1")).toMatchObject({ value: "Init-1", staged: null });
  await expect.poll(() => cellState("0:2")).toMatchObject({ value: "500 CFM", staged: null });

  const peaStage = await runCells(pea, "parameter-values", 0, {
    edits: [{ target: { at: "parameter", canonical: FAN_FLOW }, text: "420 CFM" }],
  });
  expect(peaStage.parsed, peaStage.text).toMatchObject({ status: "succeeded" });

  await expect
    .poll(() => cellState("0:2"))
    .toMatchObject({ value: "420 CFM", staged: null, proposal: true, tone: "pea" });
  expect(await cellState("1:2")).toMatchObject({
    value: "420 CFM",
    staged: null,
    proposal: true,
    tone: "pea",
  });

  await paste("0:1", "North wing");
  await expect.poll(() => cellState("0:1")).toMatchObject({ value: "North wing", staged: "human" });

  await paste("1:3", "M-600");
  await expect.poll(() => cellState("1:3")).toMatchObject({ value: "M-600", staged: "human" });
  expect(await cellState("0:3")).toMatchObject({ value: "M-600", staged: "human" });

  await expect.poll(() => input.click({ name: /^Undo/ })).toMatchObject({ outcome: "done" });
  await expect.poll(() => cellState("1:3")).toMatchObject({ value: "M-500", staged: null });
  expect(await cellState("0:1")).toMatchObject({ value: "North wing", staged: "human" });
  expect((await paramWork()).doc.targets[FAN_FLOW_KEY]).toMatchObject({
    edit: null,
    suggestion: { by: "pea", value: { value: "420" } },
  });

  await paste("1:3", "M-600");
  await expect.poll(() => cellState("1:3")).toMatchObject({ value: "M-600", staged: "human" });

  await expect
    .poll(() => input.click({ role: "button", name: "Write to Revit" }))
    .toMatchObject({ outcome: "done" });
  await expect.poll(bodyText).toContain("Comments: Init-1 → North wing");
  expect(await bodyText()).toContain("Model: M-500 → M-600");
  expect(await bodyText()).toContain("1 suggestion left waiting");
  expect(await bodyText()).not.toContain("Flow: 500 CFM → 420 CFM");
  expect((await latestReceipt("sheet.plan"))?.suggestionsWaiting).toBe(1);

  await expect
    .poll(() => input.click({ role: "button", name: "apply" }))
    .toMatchObject({ outcome: "done" });
  await expect.poll(() => world.model.comments.f1).toBe("North wing");
  expect(world.model.modelName).toBe("M-600");
  expect(world.model.flow).toBe("500");
  expect(world.model.writes).toHaveLength(1);
  expect(world.model.writes[0]?.edits.map((e) => e.parameterId).sort()).toEqual([802, 902]);
  await expect.poll(bodyText).toContain("1 suggestion left waiting");
  await expect
    .poll(async () => {
      const r = await latestReceipt("sheet.apply");
      return r?.state === "succeeded" ? r.suggestionsWaiting : null;
    })
    .toBe(1);

  const afterWrite = await paramWork();
  expect(afterWrite.doc.targets[EF1_COMMENTS_KEY]?.edit).toBeUndefined();
  expect(afterWrite.doc.targets[FAN_MODEL_KEY]?.edit).toBeUndefined();
  expect(afterWrite.doc.targets[FAN_FLOW_KEY]?.suggestion).toMatchObject({
    by: "pea",
    value: { value: "420" },
  });

  await expect
    .poll(() => input.click({ role: "button", name: "Put back" }))
    .toMatchObject({ outcome: "done" });
  await expect
    .poll(() => input.click({ role: "button", name: /Put back EF-1 .* Comments/ }))
    .toMatchObject({ outcome: "done" });
  await expect
    .poll(() => input.click({ role: "button", name: "Confirm put-back" }))
    .toMatchObject({ outcome: "done" });
  await expect.poll(() => world.model.comments.f1).toBe("Init-1");
  await expect.poll(bodyText).toContain("Put back to Init-1.");
  expect(world.model.flow).toBe("500");
  expect((await paramWork()).doc.targets[FAN_FLOW_KEY]).toMatchObject({
    edit: null,
    suggestion: { by: "pea", value: { value: "420" } },
  });

  await expect
    .poll(() => input.click({ role: "button", name: /^Accept .*Flow/ }))
    .toMatchObject({ outcome: "done" });
  await expect
    .poll(async () => (await paramWork()).doc.targets[FAN_FLOW_KEY]?.edit?.acceptedBy, {
      timeout: 10_000,
    })
    .toBe("human");

  await expect
    .poll(() => input.click({ role: "button", name: "Write to Revit" }))
    .toMatchObject({ outcome: "done" });
  await expect.poll(bodyText).toContain("Flow: 500 CFM → 420 CFM");
  expect(await bodyText()).not.toContain("left waiting");
  expect((await latestReceipt("sheet.plan"))?.suggestionsWaiting).toBeUndefined();

  await expect
    .poll(() => input.click({ role: "button", name: "apply" }))
    .toMatchObject({ outcome: "done" });
  await expect.poll(() => world.model.flow).toBe("420");
  await expect
    .poll(async () => {
      const r = await latestReceipt("sheet.apply");
      return r?.state === "succeeded" ? (r.suggestionsWaiting ?? 0) : null;
    })
    .toBe(0);
}, 120_000);

test("Chromium: same shared Type cell with both person edit and waiting suggestion writes only person edit, survives work undo and put-back, and Pea cannot write unaccepted suggestion", async () => {
  assertWebBuilt();
  const world = createSharedTypeScheduleWorld();
  const { host, pea, page, input, bodyText, cellState, paste, paramWork, latestReceipt } =
    await openTableHost(world);

  await page.send("Page.navigate", { url: `${host.baseUrl}/schedules?target=${DOC_KEY}` });
  await expect.poll(bodyText).toContain("2/2");

  await paste("1:2", "450 CFM");
  await expect.poll(() => cellState("1:2")).toMatchObject({ value: "450 CFM", staged: "human" });
  expect(await cellState("0:2")).toMatchObject({ value: "450 CFM", staged: "human" });

  const { handle: revAfterHuman } = await paramWork();
  const peaStage = await runCells(pea, "parameter-values", revAfterHuman.revision, {
    edits: [
      { target: { at: "parameter", canonical: FAN_FLOW }, text: "420 CFM" },
      { target: { at: "parameter", canonical: EF2_COMMENTS }, text: "Pea note" },
    ],
  });
  expect(peaStage.parsed, peaStage.text).toMatchObject({ status: "succeeded" });

  await expect.poll(bodyText).toContain("Replaces your draft");
  expect((await paramWork()).doc.targets[FAN_FLOW_KEY]).toMatchObject({
    edit: { by: "human", value: { value: "450" } },
    suggestion: { by: "pea", value: { value: "420" } },
  });

  await expect.poll(() => input.click({ name: /^Undo/ })).toMatchObject({ outcome: "done" });
  await expect
    .poll(() => cellState("0:2"))
    .toMatchObject({ value: "420 CFM", staged: null, proposal: true });
  const afterUndo = await paramWork();
  expect(afterUndo.doc.targets[FAN_FLOW_KEY]?.edit).toBeUndefined();
  expect(afterUndo.doc.targets[FAN_FLOW_KEY]?.suggestion).toMatchObject({
    by: "pea",
    value: { value: "420" },
  });

  const bypassPlan = await runAction(pea, "sheet.plan", {
    work: afterUndo.handle,
    targets: [EF2_COMMENTS_KEY],
  });
  expect(bypassPlan.text).not.toContain('"state":"succeeded"');
  expect(world.model.comments.f2).toBe("Init-2");

  await paste("1:2", "450 CFM");
  await expect.poll(() => cellState("1:2")).toMatchObject({ value: "450 CFM", staged: "human" });
  const { handle: revRestaged } = await paramWork();
  expect(
    (
      await runCells(pea, "parameter-values", revRestaged.revision, {
        edits: [{ target: { at: "parameter", canonical: FAN_FLOW }, text: "420 CFM" }],
      })
    ).parsed,
  ).toMatchObject({ status: "succeeded" });
  await expect.poll(bodyText).toContain("Replaces your draft");

  await expect
    .poll(() => input.click({ role: "button", name: "Write to Revit" }))
    .toMatchObject({ outcome: "done" });
  await expect.poll(bodyText).toContain("Flow: 500 CFM → 450 CFM");
  expect(await bodyText()).toContain("2 suggestions left waiting");
  expect((await latestReceipt("sheet.plan"))?.suggestionsWaiting).toBe(2);

  await expect
    .poll(() => input.click({ role: "button", name: "apply" }))
    .toMatchObject({ outcome: "done" });
  await expect.poll(() => world.model.flow).toBe("450");
  expect(world.model.comments.f2).toBe("Init-2");
  await expect
    .poll(async () => {
      const r = await latestReceipt("sheet.apply");
      return r?.state === "succeeded" ? r.suggestionsWaiting : null;
    })
    .toBe(2);
  const afterCoveredWrite = await paramWork();
  expect(afterCoveredWrite.doc.targets[FAN_FLOW_KEY]?.edit).toBeUndefined();
  expect(afterCoveredWrite.doc.targets[FAN_FLOW_KEY]?.suggestion).toMatchObject({
    by: "pea",
    value: { value: "420" },
  });
  expect(afterCoveredWrite.doc.targets[EF2_COMMENTS_KEY]?.suggestion).toMatchObject({
    by: "pea",
    value: "Pea note",
  });

  await expect
    .poll(() => input.click({ role: "button", name: "Put back" }))
    .toMatchObject({ outcome: "done" });
  await expect
    .poll(() => input.click({ role: "button", name: /Put back EF .* Flow/ }))
    .toMatchObject({ outcome: "done" });
  await expect
    .poll(() => input.click({ role: "button", name: "Confirm put-back" }))
    .toMatchObject({ outcome: "done" });
  await expect.poll(() => world.model.flow).toBe("500");
  await expect.poll(bodyText).toContain("Put back to 500 CFM.");
  expect((await paramWork()).doc.targets[FAN_FLOW_KEY]?.suggestion).toMatchObject({
    by: "pea",
    value: { value: "420" },
  });

  await expect
    .poll(() => input.click({ role: "button", name: /^Accept .*Flow/ }))
    .toMatchObject({ outcome: "done" });
  await expect
    .poll(async () => (await paramWork()).doc.targets[FAN_FLOW_KEY]?.edit?.acceptedBy, {
      timeout: 10_000,
    })
    .toBe("human");
  await expect
    .poll(() => input.click({ role: "button", name: "Write to Revit" }))
    .toMatchObject({ outcome: "done" });
  await expect.poll(bodyText).toContain("Flow: 500 CFM → 420 CFM");
  expect(await bodyText()).toContain("1 suggestion left waiting");
  await expect
    .poll(() => input.click({ role: "button", name: "apply" }))
    .toMatchObject({ outcome: "done" });
  await expect.poll(() => world.model.flow).toBe("420");
  expect(world.model.comments.f2).toBe("Init-2");
  await expect
    .poll(async () => {
      const r = await latestReceipt("sheet.apply");
      return r?.state === "succeeded" ? r.suggestionsWaiting : null;
    })
    .toBe(1);
}, 120_000);
