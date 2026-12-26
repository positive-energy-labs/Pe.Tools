import revitAnswers from "../../../packages/host-core/tests/project-home-answers.json" with { type: "json" };
import { gestures, openBrowser } from "@pe/browser";
import {
  canonicalTargetKey,
  decisionKey,
  decisionSubject,
  parameterValuesWork,
  sourceRevisionRecord,
  uniqueIdSchema,
} from "@pe/host-contracts/agent";
import type { RevitApplyParameterValues } from "@pe/host-contracts/generated";
import { sha256Hex } from "@pe/host-core";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, onTestFinished, test } from "vite-plus/test";
import { webClient } from "../../../scripts/web-paths.ts";
import { resolveDesktopHostConfig } from "../src/desktop-config.ts";
import { HOST_CONTRACT_VERSION } from "../src/build-stamp.ts";
import { HOST_CONTEXT_HEADER, HOST_RUNTIME_SERVICE_HEADER } from "@pe/host-contracts/contracts";
import { reveal } from "@pe/host-contracts/credential-read";
import { mintContext, retireContext } from "../src/page-identity.ts";
import {
  bootHost,
  DOC_KEY,
  DOC_FENCE,
  SESSION_ID,
  rawHttp,
  jsonReply,
  openMcpSession,
} from "./action-host.ts";
import { settle } from "./effect-test.ts";
import { wrote } from "./write-record.ts";

const manual = join(
  import.meta.dirname,
  "../../../products/ducts/domain/src/fixtures/catalogs/price-lbp/lbp.pdf",
);

const FAN_TYPE = {
  ownerKind: "element-type" as const,
  scope: "type" as const,
  stableTargetId: "type-ef",
  parameterId: 901,
};
const PUMP_TYPE = {
  ownerKind: "element-type" as const,
  scope: "type" as const,
  stableTargetId: "type-pump",
  parameterId: 902,
};
const FAN_KEY = canonicalTargetKey(FAN_TYPE);
const PUMP_KEY = canonicalTargetKey(PUMP_TYPE);
const HIDDEN = { ...FAN_TYPE, parameterId: 903 };

const CFM_UNIT = {
  specTypeId: "autodesk.spec.aec.hvac:airFlow-2.0.0",
  typeId: "autodesk.unit.unit:cubicFeetPerMinute-1.0.1",
  symbol: "CFM",
};

type NativeApply = RevitApplyParameterValues.Req.Request;

function createSheetWorld() {
  const model = {
    raw: "500",
    pumpRaw: "60",
    locked: false,
    race: false,
    writes: [] as NativeApply[],
    firmFile: "",
  };
  const fanTarget = () => ({
    documentKey: DOC_KEY,
    elementId: 200,
    uniqueId: FAN_TYPE.stableTargetId,
    elementLabel: "EF",
    parameterId: FAN_TYPE.parameterId,
    parameterName: "Flow",
    scope: "type",
    storageType: "Double",
    isReadOnly: model.locked,
    readOnlyReason: model.locked ? "Grouped member is locked" : null,
    hasValue: true,
    rawValue: model.raw,
    displayValue: `${model.raw} CFM`,
    displayUnit: CFM_UNIT,
  });
  const pumpTarget = () => ({
    documentKey: DOC_KEY,
    elementId: 300,
    uniqueId: PUMP_TYPE.stableTargetId,
    elementLabel: "P-1",
    parameterId: PUMP_TYPE.parameterId,
    parameterName: "Flow",
    scope: "type",
    storageType: "Double",
    isReadOnly: false,
    readOnlyReason: null as string | null,
    hasValue: true,
    rawValue: model.pumpRaw,
    displayValue: `${model.pumpRaw} GPM`,
    displayUnit: { specTypeId: "flow", typeId: "GPM", symbol: "GPM" },
  });
  const targetFor = (uid?: string | null, id?: number | null) =>
    uid === PUMP_TYPE.stableTargetId
      ? pumpTarget()
      : id === HIDDEN.parameterId
        ? { ...fanTarget(), parameterId: id, parameterName: "Hidden flow" }
        : fanTarget();

  const fans = Array.from({ length: 6 }, (_, i) => ({
    rowNumber: i + 1,
    elementId: 101 + i,
    uniqueId: `f${i + 1}`,
    mark: `EF-${i + 1}`,
  }));

  const exchange = (_session: string, request: { body?: string }) => {
    const {
      requestId = randomUUID(),
      key,
      body: payload = {},
      target,
    } = JSON.parse(request.body || "{}");
    const ok = (result: unknown, mutates = false) =>
      jsonReply({
        requestId,
        key,
        verdict: "ok",
        ranOn: target,
        ...(mutates && { touched: wrote(["Edit"], { modified: [200] }) }),
        result,
      });
    if (key === "host.ops.catalog") {
      return ok({
        hostContractVersion: HOST_CONTRACT_VERSION,
        keys: [
          "host.ops.catalog",
          "project.home.get",
          "revit.catalog.schedules",
          "revit.detail.schedules",
          "revit.detail.parameter-values",
          "revit.resolve.unit-value",
          "revit.apply.parameter-values",
        ],
      });
    }
    if (key === "project.home.get") {
      return ok({
        ...revitAnswers.bound,
        path: "Projects/clinic",
        set: "a".repeat(32),
        username: "engineer",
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
              { columnNumber: 1, headerText: "Flow", fieldName: "Flow" },
            ],
            rows: fans.map((fan) => ({
              rowNumber: fan.rowNumber,
              kind: "Data",
              values: [fan.mark, `${model.raw} CFM`],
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
                  targetElementIds: [200],
                  parameterName: "Flow",
                  parameterId: 901,
                  storageType: "Double",
                  rawValue: model.raw,
                  displayValue: `${model.raw} CFM`,
                  isTypeParameter: true,
                  isEditable: !model.locked,
                  blocker: model.locked ? "ReadOnly" : "None",
                  targets: [fanTarget()],
                  displayUnit: CFM_UNIT,
                },
              ],
            })),
          },
        ],
      });
    }
    if (key === "revit.resolve.unit-value") {
      const text = String((payload as { text?: string }).text ?? "");
      const num = Number(text.replace(/\s*(CFM|GPM)$/i, ""));
      return ok(
        Number.isFinite(num)
          ? { ok: true, value: num }
          : { ok: false, refusal: "Not a valid flow" },
      );
    }
    if (key === "revit.detail.parameter-values") {
      const { edits = [] } = payload as NativeApply;
      return ok({
        dryRun: true,
        applied: 0,
        documentKey: DOC_KEY,
        types: [
          {
            uniqueId: FAN_TYPE.stableTargetId,
            name: "EF",
            affectedCount: 6,
            placedUniqueIds: fans.map((f) => f.uniqueId),
          },
        ],
        results: edits.map((edit, index) => {
          const cur = targetFor(edit.uniqueId, edit.parameterId);
          return {
            index,
            ok: !cur.isReadOnly,
            current: cur,
            ...(cur.isReadOnly ? { error: cur.readOnlyReason ?? "Read-only" } : {}),
          };
        }),
      });
    }
    if (key === "revit.apply.parameter-values") {
      const req = payload as NativeApply;
      model.writes.push(req);
      if (model.race && model.firmFile) {
        writeFileSync(model.firmFile, JSON.stringify({ designFriction: 0.22 }));
      }
      const results = req.edits.map((edit, index) => {
        const was = targetFor(edit.uniqueId, edit.parameterId);
        if (was.isReadOnly)
          return { index, ok: false, current: was, error: was.readOnlyReason ?? "Read-only" };
        if (edit.expected?.rawValue !== was.rawValue)
          return { index, ok: false, current: was, error: "Changed in Revit" };
        if (edit.uniqueId === PUMP_TYPE.stableTargetId) model.pumpRaw = edit.value!;
        else model.raw = edit.value!;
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

function assertWebBuilt() {
  const owner = join(webClient, "pe-web-build.json");
  expect(
    existsSync(owner) && (JSON.parse(readFileSync(owner, "utf8")) as { service: string }).service,
    `Run 'PE_WEB_CHECKOUT_HOST=1 pnpm --dir ts --filter @pe/web build' first (${webClient})`,
  ).toBe(resolveDesktopHostConfig().serviceName);
}

async function openSheetHost(world: ReturnType<typeof createSheetWorld>) {
  const host = await bootHost({
    webRoot: webClient,
    asksProjectHome: true,
    exchange: world.exchange,
    setupHomes: ({ firmHome, isolatedRoot }) => {
      mkdirSync(join(firmHome, "Settings"), { recursive: true });
      mkdirSync(join(isolatedRoot, "shared-drive", "Projects/clinic"), { recursive: true });
      world.model.firmFile = join(firmHome, "Settings", "ducts.json");
    },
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
  const cellState = (coord: string) =>
    page.evaluate((c) => {
      const el = document.querySelector<HTMLElement>(`[data-grid-cell="${c}"]`);
      if (!el) return null;
      return {
        value: el.querySelector(".pe-grid-cell-value")?.textContent ?? null,
        staged: el.dataset.staged ?? null,
        active: "gridActive" in el.dataset,
        refused: "gridRefused" in el.dataset,
        alert: el.querySelector('[role="alert"]')?.textContent ?? null,
      };
    }, coord);
  const paste = (tsv: string) =>
    page.evaluate((text) => {
      const target = document.activeElement ?? document.querySelector('[role="grid"]')!;
      const dt = new DataTransfer();
      dt.setData("text/plain", text);
      target.dispatchEvent(
        new ClipboardEvent("paste", { clipboardData: dt, bubbles: true, cancelable: true }),
      );
      return true;
    }, tsv);
  const setFilter = async (value: string) => {
    await expect
      .poll(() =>
        page.evaluate((next) => {
          const el = document.querySelector<HTMLInputElement>('input[aria-label="Filter rows"]');
          if (!el) return false;
          const set = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set;
          set?.call(el, next);
          el.dispatchEvent(new Event("input", { bubbles: true }));
          el.dispatchEvent(new Event("change", { bubbles: true }));
          return el.value === next;
        }, value),
      )
      .toBe(true);
  };
  const paramWork = async () => {
    const read = await pea.callTool("pe_read", {
      key: "route:parameter-values",
      documentKey: DOC_KEY,
    });
    const answer = read.parsed.spilled
      ? JSON.parse(readFileSync(String(read.parsed.path), "utf8"))
      : read.parsed;
    expect(answer, read.text).toMatchObject({ ok: true });
    return answer.result as {
      doc: {
        targets: Record<
          string,
          { edit?: { acceptedBy?: string; value?: unknown }; suggestion?: { value?: unknown } }
        >;
      };
      handle: { key: unknown };
    };
  };
  return { host, pea, page, input, cellState, paste, setFilter, paramWork };
}

test("Chromium: Sheet filters 6 fans to 2, shows Pea + human drafts, previews hidden reach excluding unrelated drafts, applies, reopens with EvidenceViewer citation + discrepancy, and conditionally puts back", async () => {
  assertWebBuilt();
  const world = createSheetWorld();
  const { host, pea, page, input, cellState, paste, setFilter, paramWork } =
    await openSheetHost(world);
  const bodyText = () => page.evaluate(() => document.body.innerText.replace(/\s+/g, " "));

  await page.send("Page.navigate", { url: `${host.baseUrl}/sheet?target=${DOC_KEY}` });
  await expect.poll(bodyText, { timeout: 30_000 }).toContain("6/6");
  await expect.poll(() => cellState("0:1")).toMatchObject({ value: "500 CFM", staged: null });

  await setFilter("EF-1, EF-2");
  await expect.poll(bodyText).toContain("2/6");

  const settings = { key: "route:settings", file: "firm/Settings/ducts.json" };
  const firmDraft = await pea.callTool("pe_do", {
    ...settings,
    key: "route:settings.edit",
    expectedRevision: 0,
    input: {
      asked: true,
      edits: [
        {
          target: { at: "setting", tier: "firm", owner: "ducts", path: ["designFriction"] },
          value: 0.12,
        },
      ],
    },
  });
  expect(firmDraft.parsed, firmDraft.text).toMatchObject({ ok: true });
  const peaStage = await pea.callTool("pe_do", {
    key: "route:parameter-values.edit",
    documentKey: DOC_KEY,
    expectedRevision: 0,
    input: {
      edits: [
        { target: { at: "parameter", canonical: FAN_TYPE }, text: "420 CFM" },
        { target: { at: "parameter", canonical: HIDDEN }, text: "310 CFM" },
        { target: { at: "parameter", canonical: PUMP_TYPE }, text: "80 GPM" },
      ],
    },
  });
  expect(peaStage.parsed, peaStage.text).toMatchObject({ ok: true });

  await expect.poll(() => cellState("0:1")).toMatchObject({ value: "500 CFM", staged: null });
  expect(await cellState("1:1")).toMatchObject({ value: "500 CFM", staged: null });
  await expect.poll(bodyText).toContain("Pea proposes 1 value");
  expect(await bodyText()).not.toContain("80 GPM");

  await expect
    .poll(() => input.click({ role: "button", name: /^Accept .*Flow/ }))
    .toMatchObject({ outcome: "done" });
  await expect
    .poll(async () => (await paramWork()).doc.targets[FAN_KEY]?.edit?.acceptedBy)
    .toBe("human");

  await expect.poll(() => input.click('[data-grid-cell="0:1"]')).toMatchObject({ outcome: "done" });
  await paste("450 CFM");
  await expect.poll(() => cellState("0:1")).toMatchObject({ value: "450 CFM", staged: "human" });
  expect(await cellState("1:1")).toMatchObject({ value: "450 CFM", staged: "human" });

  await expect
    .poll(() => input.click({ role: "button", name: "Write to Revit" }))
    .toMatchObject({ outcome: "done" });
  await expect.poll(bodyText).toContain("1 write affecting 6 placed elements");
  expect(await bodyText()).toContain("Flow: 500 CFM → 450 CFM");
  expect(await bodyText()).toContain("2 unrelated excluded");
  expect(await bodyText()).not.toContain("designFriction");
  expect(await bodyText()).toContain("EF (type): affects 6 placed");

  await expect
    .poll(() => input.click({ role: "button", name: "apply" }))
    .toMatchObject({ outcome: "done" });
  await expect.poll(() => world.model.raw).toBe("450");
  expect(world.model.writes).toHaveLength(1);
  expect(world.model.pumpRaw).toBe("60");
  await expect.poll(() => cellState("0:1")).toMatchObject({ value: "450 CFM", staged: null });

  const afterApply = await paramWork();
  expect(afterApply.doc.targets[FAN_KEY]?.edit).toBeUndefined();
  expect(afterApply.doc.targets[canonicalTargetKey(HIDDEN)]?.suggestion?.value).toMatchObject({
    value: "310",
  });
  expect(world.model.writes[0]?.edits.map((edit) => edit.parameterId)).toEqual([901]);
  expect(existsSync(world.model.firmFile)).toBe(false);
  expect((await pea.callTool("pe_read", settings)).parsed).toMatchObject({
    result: { doc: { fields: { "/designFriction": { edit: { value: 0.12 } } } } },
  });
  expect(afterApply.doc.targets[PUMP_KEY]?.suggestion?.value).toMatchObject({
    value: "80",
    unit: "GPM",
  });

  const fanDecisionKey = decisionKey({
    product: "schedules",
    cell: "Flow",
    subject: decisionSubject({
      keyKind: "UniqueId",
      key: uniqueIdSchema.parse(FAN_TYPE.stableTargetId),
    }),
  });
  const region = { left: 0.12, top: 0.2, width: 0.42, height: 0.18 };
  const manualSha = sha256Hex(readFileSync(manual));
  const record = async (input: object) => {
    const caller = mintContext({ kind: "human", via: "local" });
    try {
      const id = randomUUID();
      const answer = await rawHttp(host.baseUrl + "/actions", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          [HOST_RUNTIME_SERVICE_HEADER]: host.serviceName,
          [HOST_CONTEXT_HEADER]: reveal(caller),
        },
        body: JSON.stringify({
          id,
          key: "decisions.record",
          target: { kind: "document", key: DOC_KEY, fence: DOC_FENCE, session: SESSION_ID },
          input,
        }),
      });
      expect(answer.status, answer.text).toBe(202);
      expect((await settle(host.journal.wait(id))).state).toBe("succeeded");
    } finally {
      retireContext(caller);
    }
  };
  await record({
    decision: {
      kind: "value",
      key: fanDecisionKey,
      label: "EF Flow",
      value: "450",
      unit: "CFM",
      why: "Submittal fan curve",
      citations: [{ path: manual, page: 2, region, supports: "450 CFM at 0.6 in" }],
    },
    saw: [],
  });

  await page.send("Page.navigate", { url: `${host.baseUrl}/sheet?target=${DOC_KEY}` });
  await expect.poll(bodyText, { timeout: 30_000 }).toContain("from lbp.pdf, page 2 for 450 CFM");
  await expect.poll(() => cellState("0:1")).toMatchObject({ value: "450 CFM", staged: null });

  await expect.poll(() => input.click('[data-grid-cell="0:1"]')).toMatchObject({ outcome: "done" });
  await expect
    .poll(() => input.click({ role: "button", name: /Inspect lbp\.pdf, page 2/ }))
    .toMatchObject({ outcome: "done" });
  await expect
    .poll(() =>
      page.evaluate(() => {
        const dialog = document.querySelector<HTMLDialogElement>("dialog[data-evidence-viewer]");
        const frame = dialog?.querySelector<HTMLIFrameElement>("iframe[data-evidence-frame='pdf']");
        return { open: dialog?.open ?? false, src: frame?.getAttribute("src") ?? "" };
      }),
    )
    .toMatchObject({
      open: true,
      src: expect.stringMatching(new RegExp(`/pe/citations/${manualSha}\\?.*#page=2$`)),
    });

  await expect
    .poll(() => input.click({ role: "button", name: "Return to cell" }))
    .toMatchObject({ outcome: "done" });
  await expect
    .poll(() =>
      page.evaluate(() => ({
        open:
          document.querySelector<HTMLDialogElement>("dialog[data-evidence-viewer]")?.open ?? false,
        gridCell: (document.activeElement as HTMLElement | null)?.dataset.gridCell ?? null,
      })),
    )
    .toEqual({ open: false, gridCell: "0:1" });

  const revisedPdf = join(host.isolatedRoot, "lbp-rev-b.pdf");
  writeFileSync(revisedPdf, Buffer.concat([readFileSync(manual), Buffer.from("\n% rev B\n")]));
  await record({
    decision: sourceRevisionRecord({
      label: "lbp.pdf",
      path: revisedPdf,
      supersedes: manualSha,
      page: 2,
      region,
      revisedValue: "500",
      unit: "CFM",
      supports: "500 CFM at 0.6 in",
      why: "Revised vendor submittal",
    }),
    saw: [],
  });

  await expect.poll(bodyText).toContain("Contradicted · source revised");
  expect(world.model.raw).toBe("450");

  world.model.raw = "467";
  await expect
    .poll(() => input.click({ role: "button", name: "Put back" }))
    .toMatchObject({ outcome: "done" });
  await expect
    .poll(() => input.click({ role: "button", name: /Put back EF .* Flow/ }))
    .toMatchObject({ outcome: "done" });
  await expect.poll(bodyText).toContain("Not put back:");
  expect(world.model.raw).toBe("467");

  world.model.raw = "450";
  await expect
    .poll(() => input.click({ role: "button", name: "Put back" }))
    .toMatchObject({ outcome: "done" });
  await expect
    .poll(() =>
      page.evaluate(() =>
        Boolean(document.querySelector('[aria-label="Put back written values"]')),
      ),
    )
    .toBe(false);
  await expect
    .poll(() => input.click({ role: "button", name: "Put back" }))
    .toMatchObject({ outcome: "done" });
  await expect
    .poll(() => input.click({ role: "button", name: /Put back EF .* Flow/ }))
    .toMatchObject({ outcome: "done" });
  await expect
    .poll(() => input.click({ role: "button", name: "Confirm put-back" }))
    .toMatchObject({ outcome: "done" });
  await expect.poll(() => world.model.raw).toBe("500");
  await expect.poll(bodyText).toContain("Put back to 500 CFM.");
}, 120_000);

test("Chromium: J5 mixed paste rejects stale cell, blocks locked member write, keeps partial receipt on file failure, and Undo removes only firm setting draft", async () => {
  assertWebBuilt();
  const world = createSheetWorld();
  const { host, page, input, cellState, paste, setFilter, paramWork } = await openSheetHost(world);
  const bodyText = () => page.evaluate(() => document.body.innerText.replace(/\s+/g, " "));

  await page.send("Page.navigate", { url: `${host.baseUrl}/sheet?target=${DOC_KEY}` });
  await expect.poll(bodyText, { timeout: 30_000 }).toContain("6/6");
  await setFilter("EF-1");
  await expect.poll(bodyText).toContain("1/6");
  await expect
    .poll(() => input.click({ role: "button", name: "Firm setting" }))
    .toMatchObject({ outcome: "done" });
  await expect.poll(() => cellState("1:0")).toMatchObject({ value: "Firm · Design friction" });

  world.model.raw = "485";
  await expect.poll(() => input.click('[data-grid-cell="0:1"]')).toMatchObject({ outcome: "done" });
  await input.press("Shift+ArrowDown");
  await paste("450 CFM\n0.12");
  await expect.poll(() => cellState("0:1")).toMatchObject({ refused: true });
  expect(await bodyText()).toContain("observed parameter changed");
  expect((await cellState("0:1"))?.staged).toBeNull();
  expect((await cellState("1:1"))?.staged).toBeNull();
  const staleCheck = await paramWork();
  expect(staleCheck.doc.targets).toEqual({});

  world.model.raw = "500";
  await input.press("Escape");
  await expect.poll(() => input.click('[data-grid-cell="0:1"]')).toMatchObject({ outcome: "done" });
  await input.press("Shift+ArrowDown");
  await paste("450 CFM\n0.12");
  await expect.poll(() => cellState("0:1")).toMatchObject({ value: "450 CFM", staged: "human" });
  await expect.poll(() => cellState("1:1")).toMatchObject({ value: "0.12", staged: "human" });

  await expect
    .poll(() => input.click({ role: "button", name: "Write to Revit" }))
    .toMatchObject({ outcome: "done" });
  await expect.poll(bodyText).toContain("Firm /designFriction: 0.12");
  world.model.locked = true;
  await expect
    .poll(() => input.click({ role: "button", name: "apply" }))
    .toMatchObject({ outcome: "done" });
  await expect.poll(bodyText).toContain("locked");
  expect(world.model.writes).toHaveLength(0);
  expect(existsSync(world.model.firmFile)).toBe(false);

  world.model.locked = false;
  await expect
    .poll(() => input.click({ role: "button", name: "Write to Revit" }))
    .toMatchObject({ outcome: "done" });
  world.model.race = true;
  await expect
    .poll(() => input.click({ role: "button", name: "apply" }))
    .toMatchObject({ outcome: "done" });
  await expect.poll(() => world.model.raw).toBe("450");
  await expect.poll(() => cellState("0:1")).toMatchObject({ value: "450 CFM", staged: null });
  await expect.poll(() => cellState("1:1")).toMatchObject({ value: "0.12", staged: "human" });
  expect(JSON.parse(readFileSync(world.model.firmFile, "utf8"))).toEqual({ designFriction: 0.22 });

  const receipts = await settle(host.journal.read({ document: DOC_KEY }));
  const partial = receipts.find((r) => r.key === "sheet.apply" && r.state === "incomplete");
  expect(partial).toMatchObject({
    state: "incomplete",
    result: { parameters: { applied: 1 }, settings: { ok: false, error: expect.any(String) } },
  });

  await expect.poll(() => input.click({ name: /^Undo/ })).toMatchObject({ outcome: "done" });
  await expect.poll(() => cellState("1:1")).toMatchObject({ staged: null });
  expect(world.model.raw).toBe("450");
  expect(JSON.parse(readFileSync(world.model.firmFile, "utf8"))).toEqual({ designFriction: 0.22 });
  const afterUndo = await paramWork();
  expect(afterUndo.doc.targets[FAN_KEY]?.edit).toBeUndefined();
  expect(afterUndo.handle.key).toEqual(parameterValuesWork(DOC_KEY));
}, 120_000);
