import { runCells, runWork } from "./run-helpers.ts";
import {
  driveScheduleS13,
  type ScheduleBrowserDriver,
} from "../../../tests/proofs/src/schedule-s13-drive.ts";
import {
  assertW27RawDetail,
  driveW27NumericCell,
} from "../../../tests/proofs/src/w27-numeric-cell-drive.ts";
import { bindFile } from "@pe/host-contracts/agent";
import revitAnswers from "../../../packages/host-core/tests/project-home-answers.json" with { type: "json" };
import { gestures, openBrowser } from "@pe/browser";
import {
  canonicalTargetKey,
  type CanonicalTarget,
  type ParameterValuesDoc,
  type WorkHandle,
  decisionKey,
  decisionSubject,
  parameterValuesWork,
  sourceRevisionRecord,
  uniqueIdSchema,
} from "@pe/host-contracts/agent";
import type { RevitApplyParameterValues } from "@pe/host-contracts/generated";
import { sha256Hex } from "@pe/host-core";
import { Effect } from "effect";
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
import { holdRequests } from "./held-requests.ts";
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
      via,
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
      const parse = (t: string) => {
        const num = Number(t.replace(/\s*(CFM|GPM)$/i, ""));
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
          {
            requestId,
            key,
            verdict: "failed",
            code: "InvalidRequest",
            detail:
              "'cs:Pe.App.Host.ParameterBridgeOps.Plan' is internal; invoke its derived command.",
          },
          400,
        );
      const { edits } = payload as NativeApply;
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
          if (
            !cur.isReadOnly &&
            !edit.clear &&
            !String(edit.value ?? "").trim() &&
            (cur.storageType === "Double" || cur.storageType === "Integer")
          )
            return {
              index,
              ok: false,
              current: cur,
              code: "invalid-value",
              error: `A value is required for ${cur.storageType} parameter '${cur.parameterName}'.`,
            };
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

async function readParameterWork(pea: Awaited<ReturnType<typeof openMcpSession>>) {
  const read = await runWork(pea, "parameter-values");
  const answer = read.parsed.spilled
    ? JSON.parse(readFileSync(String(read.parsed.path), "utf8"))
    : read.parsed;
  expect(answer, read.text).toMatchObject({ status: "succeeded" });
  return answer.result as { doc: ParameterValuesDoc; handle: WorkHandle };
}

async function storedRevision(
  pea: Awaited<ReturnType<typeof openMcpSession>>,
  edits: [CanonicalTarget, string][],
) {
  let revision = 0;
  await expect
    .poll(async () => {
      const { doc, handle } = await readParameterWork(pea);
      revision = handle.revision;
      return edits.map(([target]) => doc.targets[canonicalTargetKey(target)]?.edit);
    })
    .toMatchObject(edits.map(([, value]) => ({ by: "human", value })));
  return revision;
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
        prior: el.querySelector(".pe-grid-cell-prior")?.textContent ?? null,
        staged: el.dataset.staged ?? null,
        proposal: "proposal" in el.dataset,
        tone: el.dataset.tone ?? null,
        wash: "wash" in el.dataset,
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
  const paramWork = () => readParameterWork(pea);
  return { host, pea, page, input, cellState, paste, setFilter, paramWork };
}

test("Chromium: Sheet filters 6 fans to 2, shows Pea + human drafts, previews hidden reach excluding unrelated drafts, applies, reopens with EvidenceViewer citation + discrepancy, and conditionally puts back", async () => {
  assertWebBuilt();
  const world = createSheetWorld();
  const { host, pea, page, input, cellState, paste, setFilter, paramWork } =
    await openSheetHost(world);
  const bodyText = () => page.evaluate(() => document.body.innerText.replace(/\s+/g, " "));

  await page.send("Page.navigate", { url: `${host.baseUrl}/sheet?target=${DOC_KEY}` });
  await expect.poll(bodyText).toContain("6/6");
  await expect.poll(() => cellState("0:1")).toMatchObject({ value: "500 CFM", staged: null });

  await setFilter("EF-1, EF-2");
  await expect.poll(bodyText).toContain("2/6");

  const settings = bindFile({ home: "firm", path: "Settings/ducts.json" });
  const firmDraft = await runCells(
    pea,
    "settings",
    0,
    {
      asked: true,
      edits: [
        {
          target: { at: "setting", tier: "firm", owner: "ducts", path: ["designFriction"] },
          value: 0.12,
        },
      ],
    },
    settings,
  );
  expect(firmDraft.parsed, firmDraft.text).toMatchObject({ status: "succeeded" });
  const peaStage = await runCells(pea, "parameter-values", 0, {
    edits: [
      { target: { at: "parameter", canonical: FAN_TYPE }, text: "420 CFM" },
      { target: { at: "parameter", canonical: HIDDEN }, text: "310 CFM" },
      { target: { at: "parameter", canonical: PUMP_TYPE }, text: "80 GPM" },
    ],
  });
  expect(peaStage.parsed, peaStage.text).toMatchObject({ status: "succeeded" });

  await expect
    .poll(() => cellState("0:1"))
    .toMatchObject({
      value: "420 CFM",
      prior: "500 CFM →",
      staged: null,
      proposal: true,
      tone: "pea",
      wash: true,
    });
  expect(await cellState("1:1")).toMatchObject({
    value: "420 CFM",
    prior: "500 CFM →",
    staged: null,
    proposal: true,
    tone: "pea",
    wash: true,
  });
  await expect.poll(bodyText).toContain("Pea proposes 1 value");
  expect(await bodyText()).not.toContain("element type-ef");
  expect(await bodyText()).not.toContain("80 GPM");

  await expect
    .poll(() => input.click({ role: "button", name: /^Accept .*Flow/ }))
    .toMatchObject({ outcome: "done" });
  await expect
    .poll(async () => (await paramWork()).doc.targets[FAN_KEY]?.edit?.acceptedBy)
    .toBe("human");

  await expect.poll(() => input.click('[data-grid-cell="0:1"]')).toMatchObject({ outcome: "done" });
  await paste("450 CFM");
  await expect
    .poll(() => cellState("0:1"))
    .toMatchObject({
      value: "450 CFM",
      prior: "500 CFM →",
      staged: "human",
    });
  expect(await cellState("1:1")).toMatchObject({
    value: "450 CFM",
    prior: "500 CFM →",
    staged: "human",
  });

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
  expect((await runWork(pea, "settings", settings)).parsed).toMatchObject({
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
  await expect.poll(bodyText).toContain("from lbp.pdf, page 2 for 450 CFM");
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

test("Chromium: stale paste rejects observed mismatch, blocks locked member write, and Undo clears staged draft", async () => {
  assertWebBuilt();
  const world = createSheetWorld();
  const { host, page, input, cellState, paste, setFilter, paramWork } = await openSheetHost(world);
  const bodyText = () => page.evaluate(() => document.body.innerText.replace(/\s+/g, " "));

  await page.send("Page.navigate", { url: `${host.baseUrl}/sheet?target=${DOC_KEY}` });
  await expect.poll(bodyText).toContain("6/6");
  expect(await bodyText()).not.toContain("Firm setting");
  await setFilter("EF-1");
  await expect.poll(bodyText).toContain("1/6");

  world.model.raw = "485";
  await expect.poll(() => input.click('[data-grid-cell="0:1"]')).toMatchObject({ outcome: "done" });
  await paste("450 CFM");
  await expect.poll(() => cellState("0:1")).toMatchObject({ refused: true });
  expect(await bodyText()).toContain("observed parameter changed");
  expect((await cellState("0:1"))?.staged).toBeNull();
  const staleCheck = await paramWork();
  expect(staleCheck.doc.targets).toEqual({});

  world.model.raw = "500";
  await input.press("Escape");
  await expect.poll(() => input.click('[data-grid-cell="0:1"]')).toMatchObject({ outcome: "done" });
  await paste("450 CFM");
  await expect
    .poll(() => cellState("0:1"))
    .toMatchObject({
      value: "450 CFM",
      prior: "500 CFM →",
      staged: "human",
    });

  await expect
    .poll(() => input.click({ role: "button", name: "Write to Revit" }))
    .toMatchObject({ outcome: "done" });
  await expect.poll(bodyText).toContain("1 write affecting 6 placed elements");
  world.model.locked = true;
  await expect
    .poll(() => input.click({ role: "button", name: "apply" }))
    .toMatchObject({ outcome: "done" });
  await expect.poll(bodyText).toContain("locked");
  expect(world.model.writes).toHaveLength(0);

  await expect.poll(() => input.click({ name: /^Undo/ })).toMatchObject({ outcome: "done" });
  await expect.poll(() => cellState("0:1")).toMatchObject({ value: "500 CFM", staged: null });
  const afterUndo = await paramWork();
  expect(afterUndo.doc.targets[FAN_KEY]?.edit).toBeUndefined();
  expect(afterUndo.handle.key).toEqual(parameterValuesWork(DOC_KEY));
}, 120_000);

test("Chromium: S13 exact shared gesture script passes end-to-end locally (type reach 37/35, old->new, Pea proposal, calc/comb/unit headers, Apply, Refresh stale)", async () => {
  assertWebBuilt();
  const state = {
    typeVal: "orig-type-note",
    inst1: "inst-1",
    inst2: "inst-2",
    elev1: "10",
    elev2: "12",
  };
  const TYPE_REF = {
    ownerKind: "element-type" as const,
    scope: "type" as const,
    stableTargetId: "type-hru-local",
    parameterId: 910,
  };
  const INST1_REF = {
    ownerKind: "element" as const,
    scope: "instance" as const,
    stableTargetId: "inst-hru-1",
    parameterId: 911,
  };
  const INST2_REF = {
    ownerKind: "element" as const,
    scope: "instance" as const,
    stableTargetId: "inst-hru-2",
    parameterId: 911,
  };
  const FT_UNIT = {
    specTypeId: "autodesk.spec.aec:length-2.0.0",
    typeId: "autodesk.unit.unit:feet-1.0.1",
    symbol: "ft",
  };
  const targetOf = (uid?: string | null, pid?: number | null) => {
    if (uid === TYPE_REF.stableTargetId || pid === 910)
      return {
        documentKey: DOC_KEY,
        elementId: 200,
        uniqueId: TYPE_REF.stableTargetId,
        elementLabel: "HeatRecoveryUnit: Heat Recovery Unit (HRU)",
        parameterId: 910,
        parameterName: "Type Comments",
        scope: "type",
        storageType: "String",
        isReadOnly: false,
        readOnlyReason: null,
        hasValue: true,
        rawValue: state.typeVal,
        displayValue: state.typeVal,
      };
    const isFirst = uid === INST1_REF.stableTargetId;
    const val = isFirst ? state.inst1 : state.inst2;
    return {
      documentKey: DOC_KEY,
      elementId: isFirst ? 101 : 102,
      uniqueId: isFirst ? INST1_REF.stableTargetId : INST2_REF.stableTargetId,
      elementLabel: isFirst ? "EQ-01" : "EQ-02",
      parameterId: 911,
      parameterName: "Comments",
      scope: "instance",
      storageType: "String",
      isReadOnly: false,
      readOnlyReason: null,
      hasValue: true,
      rawValue: val,
      displayValue: val,
    };
  };

  const host = await bootHost({
    webRoot: webClient,
    asksProjectHome: true,
    setupHomes: ({ isolatedRoot }) => {
      mkdirSync(join(isolatedRoot, "shared-drive", "Projects/clinic"), { recursive: true });
    },
    exchange: (_session, request) => {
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
          ...(mutates && { touched: wrote(["Edit"], { modified: [200, 101, 102] }) }),
          result,
        });
      if (key === "host.ops.catalog")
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
      if (key === "project.home.get")
        return ok({
          ...revitAnswers.bound,
          path: "Projects/clinic",
          set: "a".repeat(32),
          username: "engineer",
        });
      if (key === "revit.catalog.schedules")
        return ok({
          documentTitle: "Snowdon Sim",
          entries: [
            {
              scheduleId: 502,
              scheduleUniqueId: "sched-s13",
              name: "S13 Equipment Schedule",
              categoryName: "Mechanical Equipment",
              visibleBodyRowCount: 2,
              isPlacedOnSheet: false,
              isTemplate: false,
            },
          ],
        });
      if (key === "revit.detail.schedules")
        return ok({
          documentTitle: "Snowdon Sim",
          entries: [
            {
              scheduleId: 502,
              scheduleUniqueId: "sched-s13",
              scheduleName: "S13 Equipment Schedule",
              columns: [
                { columnNumber: 0, headerText: "Mark", fieldName: "Mark" },
                { columnNumber: 1, headerText: "Type Comments", fieldName: "Type Comments" },
                { columnNumber: 2, headerText: "Comments", fieldName: "Comments" },
                { columnNumber: 3, headerText: "Elevation", fieldName: "Elevation" },
                { columnNumber: 4, headerText: "Pct", fieldName: "Pct", isCalculated: true },
                {
                  columnNumber: 5,
                  headerText: "Mark + Comments",
                  fieldName: "Mark + Comments",
                  isCombinedParameter: true,
                },
              ],
              rows: [
                {
                  rowNumber: 1,
                  mark: "EQ-01",
                  uid: INST1_REF.stableTargetId,
                  eid: 101,
                  inst: state.inst1,
                  elev: state.elev1,
                },
                {
                  rowNumber: 2,
                  mark: "EQ-02",
                  uid: INST2_REF.stableTargetId,
                  eid: 102,
                  inst: state.inst2,
                  elev: state.elev2,
                },
              ].map((r) => ({
                rowNumber: r.rowNumber,
                kind: "Data",
                values: [
                  r.mark,
                  state.typeVal,
                  r.inst,
                  `${r.elev} ft`,
                  "50%",
                  `${r.mark} / ${r.inst}`,
                ],
                subjectIds: [r.eid],
                bindings: [
                  {
                    columnNumber: 0,
                    targetElementIds: [r.eid],
                    parameterName: "Mark",
                    parameterId: 801,
                    storageType: "String",
                    rawValue: r.mark,
                    displayValue: r.mark,
                    isTypeParameter: false,
                    isEditable: true,
                    blocker: "None",
                    targets: [
                      {
                        documentKey: DOC_KEY,
                        elementId: r.eid,
                        uniqueId: r.uid,
                        elementLabel: r.mark,
                        parameterId: 801,
                        parameterName: "Mark",
                        scope: "instance",
                        storageType: "String",
                        isReadOnly: false,
                        hasValue: true,
                        rawValue: r.mark,
                        displayValue: r.mark,
                      },
                    ],
                  },
                  {
                    columnNumber: 1,
                    targetElementIds: [200],
                    parameterName: "Type Comments",
                    parameterId: 910,
                    storageType: "String",
                    rawValue: state.typeVal,
                    displayValue: state.typeVal,
                    isTypeParameter: true,
                    isEditable: true,
                    blocker: "None",
                    targets: [targetOf(TYPE_REF.stableTargetId, 910)],
                  },
                  {
                    columnNumber: 2,
                    targetElementIds: [r.eid],
                    parameterName: "Comments",
                    parameterId: 911,
                    storageType: "String",
                    rawValue: r.inst,
                    displayValue: r.inst,
                    isTypeParameter: false,
                    isEditable: true,
                    blocker: "None",
                    targets: [targetOf(r.uid, 911)],
                  },
                  {
                    columnNumber: 3,
                    targetElementIds: [r.eid],
                    parameterName: "Elevation",
                    parameterId: 912,
                    storageType: "Double",
                    rawValue: r.elev,
                    displayValue: `${r.elev} ft`,
                    isTypeParameter: false,
                    isEditable: true,
                    blocker: "None",
                    displayUnit: FT_UNIT,
                    targets: [
                      {
                        documentKey: DOC_KEY,
                        elementId: r.eid,
                        uniqueId: r.uid,
                        elementLabel: r.mark,
                        parameterId: 912,
                        parameterName: "Elevation",
                        scope: "instance",
                        storageType: "Double",
                        isReadOnly: false,
                        hasValue: true,
                        rawValue: r.elev,
                        displayValue: `${r.elev} ft`,
                        displayUnit: FT_UNIT,
                      },
                    ],
                  },
                  {
                    columnNumber: 4,
                    targetElementIds: [],
                    storageType: "None",
                    isTypeParameter: false,
                    isEditable: false,
                    blocker: "CalculatedField",
                    targets: [],
                  },
                  {
                    columnNumber: 5,
                    targetElementIds: [],
                    storageType: "None",
                    isTypeParameter: false,
                    isEditable: false,
                    blocker: "CombinedParameterField",
                    targets: [],
                  },
                ],
              })),
            },
          ],
        });
      if (key === "revit.detail.parameter-values") {
        if (!via)
          return jsonReply(
            {
              requestId,
              key,
              verdict: "failed",
              code: "InvalidRequest",
              detail:
                "'cs:Pe.App.Host.ParameterBridgeOps.Plan' is internal; invoke its derived command.",
            },
            400,
          );
        const { edits } = payload as NativeApply;
        return ok({
          dryRun: true,
          applied: 0,
          documentKey: DOC_KEY,
          types: edits.some((e) => e.uniqueId === TYPE_REF.stableTargetId)
            ? [
                {
                  uniqueId: TYPE_REF.stableTargetId,
                  name: "HeatRecoveryUnit: Heat Recovery Unit (HRU)",
                  affectedCount: 37,
                  placedUniqueIds: Array.from({ length: 37 }, (_, i) => `inst-hru-${i + 1}`),
                },
              ]
            : [],
          results: edits.map((e, index) => {
            const cur = targetOf(e.uniqueId, e.parameterId);
            if (
              !e.clear &&
              !String(e.value ?? "").trim() &&
              (cur.storageType === "Double" || cur.storageType === "Integer")
            )
              return {
                index,
                ok: false,
                current: cur,
                code: "invalid-value",
                error: `A value is required for ${cur.storageType} parameter '${cur.parameterName}'.`,
              };
            return { index, ok: true, current: cur };
          }),
        });
      }
      if (key === "revit.apply.parameter-values") {
        const req = payload as NativeApply;
        const results = req.edits.map((e, index) => {
          const was = targetOf(e.uniqueId, e.parameterId);
          if (e.uniqueId === TYPE_REF.stableTargetId) state.typeVal = String(e.value ?? "");
          else if (e.uniqueId === INST1_REF.stableTargetId) state.inst1 = String(e.value ?? "");
          else if (e.uniqueId === INST2_REF.stableTargetId) state.inst2 = String(e.value ?? "");
          return {
            index,
            ok: true,
            current: was,
            kept: targetOf(e.uniqueId, e.parameterId),
            canPutBack: true,
          };
        });
        return ok({ dryRun: false, documentKey: DOC_KEY, applied: results.length, results }, true);
      }
      return jsonReply({ requestId, key, verdict: "failed", code: "Unavailable" }, 409);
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
    width: 1600,
    height: 1000,
    deviceScaleFactor: 1,
    mobile: false,
  });
  const input = gestures(page);
  const driver: ScheduleBrowserDriver = {
    page,
    text: () => page.evaluate(() => document.body.innerText.replace(/\s+/g, " ").trim()),
    click: async (t) => {
      await expect.poll(() => input.click(t)).toMatchObject({ outcome: "done" });
    },
    type: async (t, v, o) => {
      await expect
        .poll(() => input.type(t, v, { replace: true }))
        .toMatchObject({
          outcome: "done",
        });
      if (o?.submit)
        await expect.poll(() => input.press("Enter")).toMatchObject({ outcome: "done" });
    },
    press: async (k) => {
      await expect.poll(() => input.press(k)).toMatchObject({ outcome: "done" });
    },
    shot: async () => {},
  };

  await page.send("Page.navigate", { url: `${host.baseUrl}/schedules?target=${DOC_KEY}` });
  const result = await driveScheduleS13(driver, {
    typeColIdx: 1,
    instColIdx: 2,
    unitColIdx: 3,
    calcColIdx: 4,
    combColIdx: 5,
    row2Mark: "EQ-02",
    originalTypeValue: "orig-type-note",
    originalInst1: "inst-1",
    originalInst2: "inst-2",
    typeValueA: "S13-TYPE-A",
    typeValueB: "S13-TYPE-B",
    humanInstValue: "S13-INST-HUMAN",
    peaInstValue: "S13-PEA-PROP",
    totalPlaced: 37,
    hiddenCount: 35,
    stagePeaProposal: async () => {
      const rev = await storedRevision(pea, [
        [TYPE_REF, "S13-TYPE-B"],
        [INST1_REF, "S13-INST-HUMAN"],
      ]);
      const staged = await runCells(pea, "parameter-values", rev, {
        edits: [{ target: { at: "parameter", canonical: INST2_REF }, text: "S13-PEA-PROP" }],
      });
      expect(staged.parsed, staged.text).toMatchObject({
        status: "succeeded",
        result: { ok: true },
      });
    },
    triggerExternalChange: async () => {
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
            input: {
              decision: {
                kind: "value",
                key: decisionKey({
                  product: "schedules",
                  cell: "TypeComments",
                  subject: decisionSubject({
                    keyKind: "UniqueId",
                    key: uniqueIdSchema.parse(TYPE_REF.stableTargetId),
                  }),
                }),
                label: "HRU Type Comments",
                value: "S13-TYPE-B",
                why: "Submittal confirmed",
                citations: [
                  {
                    path: manual,
                    page: 2,
                    region: { left: 0.12, top: 0.2, width: 0.42, height: 0.18 },
                    supports: "Submittal confirmed",
                  },
                ],
              },
              saw: [],
            },
          }),
        });
        expect(answer.status, answer.text).toBe(202);
        expect((await settle(host.journal.wait(id))).state).toBe("succeeded");
      } finally {
        retireContext(caller);
      }
    },
  });
  expect(result.sawStaleMark).toBe(true);
  expect(state).toMatchObject({
    typeVal: "S13-TYPE-B",
    inst1: "S13-INST-HUMAN",
    inst2: "S13-PEA-PROP",
  });
}, 120_000);

test("schedule.grid.snapshot batches >500 unique type reach reads (501 -> [500, 1]) with via", async () => {
  const batchSizes: number[] = [];
  const totalTypes = 501;
  const host = await bootHost({
    exchange: (_session, request) => {
      const {
        requestId = randomUUID(),
        key,
        body: payload = {},
        target,
        via,
      } = JSON.parse(request.body || "{}");
      const ok = (result: unknown) =>
        jsonReply({ requestId, key, verdict: "ok", ranOn: target, result });
      if (key === "host.ops.catalog")
        return ok({
          hostContractVersion: HOST_CONTRACT_VERSION,
          keys: ["host.ops.catalog", "revit.detail.schedules", "revit.detail.parameter-values"],
        });
      if (key === "revit.detail.schedules")
        return ok({
          documentTitle: "Large",
          entries: [
            {
              scheduleId: 601,
              scheduleUniqueId: "sched-large",
              scheduleName: "Large Equipment Schedule",
              columns: [
                { columnNumber: 0, headerText: "Mark", fieldName: "Mark" },
                { columnNumber: 1, headerText: "Type Comments", fieldName: "Type Comments" },
              ],
              rows: Array.from({ length: totalTypes }, (_, i) => ({
                rowNumber: i + 1,
                kind: "Data",
                values: [`EQ-${i + 1}`, `note-${i + 1}`],
                subjectIds: [1000 + i],
                bindings: [
                  {
                    columnNumber: 1,
                    targetElementIds: [5000 + i],
                    parameterName: "Type Comments",
                    parameterId: 910,
                    storageType: "String",
                    rawValue: `note-${i + 1}`,
                    displayValue: `note-${i + 1}`,
                    isTypeParameter: true,
                    isEditable: true,
                    blocker: "None",
                    targets: [
                      {
                        documentKey: DOC_KEY,
                        elementId: 5000 + i,
                        uniqueId: `type-uid-${i + 1}`,
                        elementLabel: `Type ${i + 1}`,
                        parameterId: 910,
                        parameterName: "Type Comments",
                        scope: "type",
                        storageType: "String",
                        isReadOnly: false,
                        hasValue: true,
                        rawValue: `note-${i + 1}`,
                        displayValue: `note-${i + 1}`,
                      },
                    ],
                  },
                ],
              })),
            },
          ],
        });
      if (key === "revit.detail.parameter-values") {
        if (!via)
          return jsonReply({ requestId, key, verdict: "failed", code: "InvalidRequest" }, 400);
        const { edits } = payload as NativeApply;
        if (edits.length > 500)
          return jsonReply(
            {
              requestId,
              key,
              verdict: "failed",
              code: "InvalidRequest",
              detail: "exceeds 500 cap",
            },
            400,
          );
        batchSizes.push(edits.length);
        return ok({
          dryRun: true,
          applied: 0,
          documentKey: DOC_KEY,
          types: edits.map((e) => ({
            uniqueId: e.uniqueId!,
            name: `Fam: ${e.uniqueId}`,
            affectedCount: 3,
            placedUniqueIds: [`${e.uniqueId}-1`, `${e.uniqueId}-2`, `${e.uniqueId}-3`],
          })),
          results: edits.map((e, index) => ({
            index,
            ok: true,
            current: {
              documentKey: DOC_KEY,
              elementId: e.elementId,
              uniqueId: e.uniqueId!,
              parameterId: e.parameterId!,
              parameterName: "Type Comments",
              scope: "type",
              storageType: "String",
              isReadOnly: false,
              hasValue: true,
              rawValue: e.value ?? "",
              displayValue: e.value ?? "",
            },
          })),
        });
      }
      return jsonReply({ requestId, key, verdict: "failed", code: "Unavailable" }, 409);
    },
  });
  onTestFinished(() => host.close());
  const caller = mintContext({ kind: "human", via: "local" });
  try {
    const res = await rawHttp(host.baseUrl + "/schedules/readings", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        [HOST_RUNTIME_SERVICE_HEADER]: host.serviceName,
        [HOST_CONTEXT_HEADER]: reveal(caller),
        "x-pe-document-key": encodeURIComponent(DOC_KEY),
      },
      body: JSON.stringify({ key: "schedule.grid.snapshot", input: { scheduleId: 601 } }),
    });
    expect(res.status, res.text).toBe(200);
    const snap = (
      JSON.parse(res.text) as {
        snapshot: { types?: Array<{ uniqueId: string; affectedCount: number }> };
      }
    ).snapshot;
    expect(batchSizes).toEqual([500, 1]);
    expect(snap.types).toHaveLength(totalTypes);
    expect(snap.types?.find((t) => t.uniqueId === "type-uid-1")?.affectedCount).toBe(3);
    expect(snap.types?.find((t) => t.uniqueId === "type-uid-501")?.affectedCount).toBe(3);
  } finally {
    retireContext(caller);
  }
});

test("Chromium: S13 snapshot load overtaken by relevant fact re-reads once, stays stale if second read overtaken, preserves external stale, and Apply reloads written value", async () => {
  assertWebBuilt();
  let revitValue = "v1";
  let snapshotCalls = 0;
  let releaseHeld: (() => void) | null = null;
  let onSnapshotEntered: (() => void) | null = null;
  const releaseSnapshot = () => {
    const fn = releaseHeld;
    releaseHeld = null;
    fn?.();
  };
  let holdSnapshot = false;

  const host = await bootHost({
    webRoot: webClient,
    asksProjectHome: true,
    setupHomes: ({ isolatedRoot }) => {
      mkdirSync(join(isolatedRoot, "shared-drive", "Projects/clinic"), { recursive: true });
    },
    exchange: (_session, request) => {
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
          ...(mutates && { touched: wrote(["Edit"], { modified: [101] }) }),
          result,
        });
      if (key === "host.ops.catalog")
        return ok({
          hostContractVersion: HOST_CONTRACT_VERSION,
          keys: [
            "host.ops.catalog",
            "project.home.get",
            "revit.catalog.schedules",
            "revit.detail.schedules",
            "revit.detail.parameter-values",
            "revit.apply.parameter-values",
          ],
        });
      if (key === "project.home.get")
        return ok({
          ...revitAnswers.bound,
          path: "Projects/clinic",
          set: "a".repeat(32),
          username: "engineer",
        });
      if (key === "revit.catalog.schedules")
        return ok({
          documentTitle: "Race Sim",
          entries: [
            {
              scheduleId: 701,
              scheduleUniqueId: "sched-race",
              name: "Race Schedule",
              categoryName: "Mechanical Equipment",
              visibleBodyRowCount: 1,
              isPlacedOnSheet: false,
              isTemplate: false,
            },
          ],
        });
      if (key === "revit.detail.schedules") {
        snapshotCalls += 1;
        const captured = revitValue;
        const reply = ok({
          documentTitle: "Race Sim",
          entries: [
            {
              scheduleId: 701,
              scheduleUniqueId: "sched-race",
              scheduleName: "Race Schedule",
              columns: [
                { columnNumber: 0, headerText: "Mark", fieldName: "Mark" },
                { columnNumber: 1, headerText: "Comments", fieldName: "Comments" },
              ],
              rows: [
                {
                  rowNumber: 1,
                  kind: "Data",
                  values: ["EQ-01", captured],
                  subjectIds: [101],
                  bindings: [
                    {
                      columnNumber: 1,
                      targetElementIds: [101],
                      parameterName: "Comments",
                      parameterId: 911,
                      storageType: "String",
                      rawValue: captured,
                      displayValue: captured,
                      isTypeParameter: false,
                      isEditable: true,
                      blocker: "None",
                      targets: [
                        {
                          documentKey: DOC_KEY,
                          elementId: 101,
                          uniqueId: "inst-race-1",
                          elementLabel: "EQ-01",
                          parameterId: 911,
                          parameterName: "Comments",
                          scope: "instance",
                          storageType: "String",
                          isReadOnly: false,
                          hasValue: true,
                          rawValue: captured,
                          displayValue: captured,
                        },
                      ],
                    },
                  ],
                },
              ],
            },
          ],
        });
        if (holdSnapshot) {
          return Effect.promise(() =>
            new Promise<void>((resolve) => {
              releaseHeld = resolve;
              onSnapshotEntered?.();
            }).then(() => reply),
          );
        }
        return reply;
      }
      if (key === "revit.detail.parameter-values") {
        if (!via)
          return jsonReply({ requestId, key, verdict: "failed", code: "InvalidRequest" }, 400);
        const { edits } = payload as NativeApply;
        return ok({
          dryRun: true,
          applied: 0,
          documentKey: DOC_KEY,
          types: [],
          results: edits.map((_, index) => ({
            index,
            ok: true,
            current: {
              documentKey: DOC_KEY,
              elementId: 101,
              uniqueId: "inst-race-1",
              elementLabel: "EQ-01",
              parameterId: 911,
              parameterName: "Comments",
              scope: "instance",
              storageType: "String",
              isReadOnly: false,
              hasValue: true,
              rawValue: revitValue,
              displayValue: revitValue,
            },
          })),
        });
      }
      if (key === "revit.apply.parameter-values") {
        const req = payload as NativeApply;
        const was = {
          documentKey: DOC_KEY,
          elementId: 101,
          uniqueId: "inst-race-1",
          elementLabel: "EQ-01",
          parameterId: 911,
          parameterName: "Comments",
          scope: "instance",
          storageType: "String",
          isReadOnly: false,
          hasValue: true,
          rawValue: revitValue,
          displayValue: revitValue,
        };
        revitValue = String(req.edits[0]?.value ?? "");
        const kept = { ...was, rawValue: revitValue, displayValue: revitValue };
        return ok(
          {
            dryRun: false,
            documentKey: DOC_KEY,
            applied: 1,
            results: [{ index: 0, ok: true, current: was, kept, canPutBack: true }],
          },
          true,
        );
      }
      return jsonReply({ requestId, key, verdict: "failed", code: "Unavailable" }, 409);
    },
  });
  onTestFinished(() => host.close());

  const emitDocFact = async (val: string) => {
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
          input: {
            decision: {
              kind: "value",
              key: decisionKey({
                product: "schedules",
                cell: `Comments-${id.slice(0, 6)}`,
                subject: decisionSubject({
                  keyKind: "UniqueId",
                  key: uniqueIdSchema.parse("inst-race-1"),
                }),
              }),
              label: "Race Comments",
              value: val,
              why: "External update",
              citations: [
                {
                  path: manual,
                  page: 2,
                  region: { left: 0.12, top: 0.2, width: 0.42, height: 0.18 },
                  supports: val,
                },
              ],
            },
            saw: [],
          },
        }),
      });
      expect(answer.status, answer.text).toBe(202);
      expect((await settle(host.journal.wait(id))).state).toBe("succeeded");
    } finally {
      retireContext(caller);
    }
  };

  const browser = await openBrowser({ mode: "headless" });
  onTestFinished(() => browser.close());
  const page = await browser.page();
  await page.send("Page.enable");
  await page.send("Emulation.setDeviceMetricsOverride", {
    width: 1600,
    height: 1000,
    deviceScaleFactor: 1,
    mobile: false,
  });
  const input = gestures(page);
  const cellVal = () =>
    page.evaluate(
      () => document.querySelector('[data-grid-cell="0:1"] .pe-grid-cell-value')?.textContent ?? "",
    );
  const isStale = () =>
    page.evaluate(() =>
      Boolean(document.querySelector('button[aria-label="Refresh"][data-stale]')),
    );

  const isBusy = () =>
    page.evaluate(() => {
      const btn = document.querySelector<HTMLButtonElement>('button[aria-label="Refresh"]');
      return !btn || btn.disabled || btn.getAttribute("aria-busy") === "true";
    });

  await page.send("Page.navigate", { url: `${host.baseUrl}/schedules?target=${DOC_KEY}` });
  await expect.poll(cellVal).toBe("v1");
  await expect.poll(isBusy).toBe(false);
  expect(await isStale()).toBe(false);

  holdSnapshot = true;
  let entered1 = new Promise<void>((r) => {
    onSnapshotEntered = r;
  });
  await expect
    .poll(() => input.click({ role: "button", name: "Refresh" }))
    .toMatchObject({
      outcome: "done",
    });
  await entered1;
  revitValue = "v2";
  await emitDocFact("v2");
  await new Promise((r) => setTimeout(r, 150));
  holdSnapshot = false;
  releaseSnapshot();
  await expect.poll(cellVal, { timeout: 10_000 }).toBe("v2");
  expect(await isStale()).toBe(false);

  const callsBeforeDouble = snapshotCalls;
  holdSnapshot = true;
  let enteredA = new Promise<void>((r) => {
    onSnapshotEntered = r;
  });
  await expect
    .poll(() => input.click({ role: "button", name: "Refresh" }))
    .toMatchObject({
      outcome: "done",
    });
  await enteredA;
  revitValue = "v3";
  await emitDocFact("v3");
  await new Promise((r) => setTimeout(r, 150));
  let enteredB = new Promise<void>((r) => {
    onSnapshotEntered = r;
  });
  releaseSnapshot();
  await enteredB;
  revitValue = "v4";
  await emitDocFact("v4");
  await new Promise((r) => setTimeout(r, 150));
  holdSnapshot = false;
  releaseSnapshot();
  await expect.poll(isStale, { timeout: 10_000 }).toBe(true);
  expect(snapshotCalls - callsBeforeDouble).toBe(2);

  await expect
    .poll(() => input.click({ role: "button", name: "Refresh" }))
    .toMatchObject({
      outcome: "done",
    });
  await expect.poll(cellVal, { timeout: 10_000 }).toBe("v4");
  expect(await isStale()).toBe(false);

  revitValue = "v4-ext";
  await emitDocFact("v4-ext");
  await expect.poll(isStale, { timeout: 10_000 }).toBe(true);
  await expect
    .poll(() => input.click({ role: "button", name: "Refresh" }))
    .toMatchObject({
      outcome: "done",
    });
  await expect.poll(cellVal, { timeout: 10_000 }).toBe("v4-ext");
  expect(await isStale()).toBe(false);

  await expect.poll(() => input.click('[data-grid-cell="0:1"]')).toMatchObject({ outcome: "done" });
  await expect.poll(() => input.press("Enter")).toMatchObject({ outcome: "done" });
  await expect
    .poll(() => input.type(".pe-grid-cell input", "v5-applied", { replace: true }))
    .toMatchObject({ outcome: "done" });
  await expect.poll(() => input.press("Enter")).toMatchObject({ outcome: "done" });
  await expect.poll(cellVal).toBe("v5-applied");
  await page.evaluate(() => {
    const cell = document.querySelector<HTMLElement>('[data-grid-cell="0:1"]')!;
    const seen: string[] = [];
    const obs = new MutationObserver(() => {
      const text = cell.querySelector(".pe-grid-cell-value")?.textContent ?? "";
      if (seen.at(-1) !== text) seen.push(text);
    });
    obs.observe(cell, { subtree: true, childList: true, characterData: true, attributes: true });
    (window as unknown as { __w25Seen: string[]; __w25Stop: () => void }).__w25Seen = seen;
    (window as unknown as { __w25Stop: () => void }).__w25Stop = () => obs.disconnect();
    return true;
  });
  holdSnapshot = true;
  const enteredPostApply = new Promise<void>((r) => {
    onSnapshotEntered = r;
  });
  await expect
    .poll(() => input.click({ role: "button", name: "Write to Revit" }))
    .toMatchObject({ outcome: "done" });
  await expect
    .poll(() => input.click({ role: "button", name: "apply" }))
    .toMatchObject({ outcome: "done" });
  await enteredPostApply;
  await expect
    .poll(
      () =>
        page.evaluate(() => {
          const el = document.querySelector<HTMLElement>('[data-grid-cell="0:1"]');
          return {
            val: el?.querySelector(".pe-grid-cell-value")?.textContent ?? null,
            staged: el?.getAttribute("data-staged") ?? null,
            pending: el ? "gridPending" in el.dataset : false,
            hint: el?.getAttribute("data-hint") ?? "",
          };
        }),
      { timeout: 10_000 },
    )
    .toMatchObject({
      val: "v5-applied",
      staged: null,
      pending: true,
      hint: expect.stringContaining("Applied"),
    });
  revitValue = "v5-from-revit";
  holdSnapshot = false;
  releaseSnapshot();
  await expect
    .poll(
      () =>
        page.evaluate(() => {
          const el = document.querySelector<HTMLElement>('[data-grid-cell="0:1"]');
          return {
            val: el?.querySelector(".pe-grid-cell-value")?.textContent ?? null,
            pending: el ? "gridPending" in el.dataset : false,
          };
        }),
      { timeout: 10_000 },
    )
    .toEqual({ val: "v5-from-revit", pending: false });
  const w25Seen = await page.evaluate(() => {
    (window as unknown as { __w25Stop?: () => void }).__w25Stop?.();
    return (window as unknown as { __w25Seen?: string[] }).__w25Seen ?? [];
  });
  expect(w25Seen).not.toContain("v4-ext");
  await expect.poll(isStale, { timeout: 10_000 }).toBe(false);
  await expect.poll(isBusy, { timeout: 10_000 }).toBe(false);

  revitValue = "v6-ext";
  await emitDocFact("v6-ext");
  await expect.poll(isStale, { timeout: 10_000 }).toBe(true);
}, 120_000);

test("Chromium: S13 cell shrink priority (old->0, arrow visible, new wins, contested staged wins), receipt & decision-set pane fit at 1600x1000", async () => {
  assertWebBuilt();
  const state = {
    typeVal: "orig-very-long-type-comment-text",
    inst1: "orig-inst-1-note",
    inst2: "orig-inst-2-very-long-value",
    inst3: "orig-inst-3-long-value",
  };
  const TYPE_REF = {
    ownerKind: "element-type" as const,
    scope: "type" as const,
    stableTargetId: "type-fit-1",
    parameterId: 910,
  };
  const INST = [1, 2, 3].map((n) => ({
    ownerKind: "element" as const,
    scope: "instance" as const,
    stableTargetId: `inst-fit-${n}`,
    parameterId: 911,
  }));
  const targetOf = (uid?: string | null, pid?: number | null) => {
    if (uid === TYPE_REF.stableTargetId || pid === 910)
      return {
        documentKey: DOC_KEY,
        elementId: 200,
        uniqueId: TYPE_REF.stableTargetId,
        elementLabel: "HeatRecoveryUnit: Heat Recovery Unit (HRU)",
        parameterId: 910,
        parameterName: "Type Comments",
        scope: "type",
        storageType: "String",
        isReadOnly: false,
        readOnlyReason: null,
        hasValue: true,
        rawValue: state.typeVal,
        displayValue: state.typeVal,
      };
    const idx = uid === "inst-fit-1" ? 0 : uid === "inst-fit-2" ? 1 : 2;
    const val = idx === 0 ? state.inst1 : idx === 1 ? state.inst2 : state.inst3;
    return {
      documentKey: DOC_KEY,
      elementId: 101 + idx,
      uniqueId: `inst-fit-${idx + 1}`,
      elementLabel: `EQ-0${idx + 1}`,
      parameterId: 911,
      parameterName: "Comments",
      scope: "instance",
      storageType: "String",
      isReadOnly: false,
      readOnlyReason: null,
      hasValue: true,
      rawValue: val,
      displayValue: val,
    };
  };

  const host = await bootHost({
    webRoot: webClient,
    exchange: (_session, request) => {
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
          ...(mutates && { touched: wrote(["Edit"], { modified: [200, 101, 102, 103] }) }),
          result,
        });
      if (key === "host.ops.catalog")
        return ok({
          hostContractVersion: HOST_CONTRACT_VERSION,
          keys: [
            "host.ops.catalog",
            "revit.catalog.schedules",
            "revit.detail.schedules",
            "revit.detail.parameter-values",
            "revit.apply.parameter-values",
          ],
        });
      if (key === "revit.catalog.schedules")
        return ok({
          documentTitle: "Fit Sim",
          entries: [
            {
              scheduleId: 702,
              scheduleUniqueId: "sched-fit",
              name: "S13 Equipment Schedule",
              categoryName: "Mechanical Equipment",
              visibleBodyRowCount: 3,
              isPlacedOnSheet: false,
              isTemplate: false,
            },
          ],
        });
      if (key === "revit.detail.schedules")
        return ok({
          documentTitle: "Fit Sim",
          entries: [
            {
              scheduleId: 702,
              scheduleUniqueId: "sched-fit",
              scheduleName: "S13 Equipment Schedule",
              columns: [
                { columnNumber: 0, headerText: "Mark", fieldName: "Mark" },
                { columnNumber: 1, headerText: "Type Comments", fieldName: "Type Comments" },
                { columnNumber: 2, headerText: "Comments", fieldName: "Comments" },
              ],
              rows: [
                { n: 1, uid: "inst-fit-1", val: state.inst1 },
                { n: 2, uid: "inst-fit-2", val: state.inst2 },
                { n: 3, uid: "inst-fit-3", val: state.inst3 },
              ].map((r) => ({
                rowNumber: r.n,
                kind: "Data",
                values: [`EQ-0${r.n}`, state.typeVal, r.val],
                subjectIds: [100 + r.n],
                bindings: [
                  {
                    columnNumber: 1,
                    targetElementIds: [200],
                    parameterName: "Type Comments",
                    parameterId: 910,
                    storageType: "String",
                    rawValue: state.typeVal,
                    displayValue: state.typeVal,
                    isTypeParameter: true,
                    isEditable: true,
                    blocker: "None",
                    targets: [targetOf(TYPE_REF.stableTargetId, 910)],
                  },
                  {
                    columnNumber: 2,
                    targetElementIds: [100 + r.n],
                    parameterName: "Comments",
                    parameterId: 911,
                    storageType: "String",
                    rawValue: r.val,
                    displayValue: r.val,
                    isTypeParameter: false,
                    isEditable: true,
                    blocker: "None",
                    targets: [targetOf(r.uid, 911)],
                  },
                ],
              })),
            },
          ],
        });
      if (key === "revit.detail.parameter-values") {
        if (!via)
          return jsonReply({ requestId, key, verdict: "failed", code: "InvalidRequest" }, 400);
        const { edits } = payload as NativeApply;
        return ok({
          dryRun: true,
          applied: 0,
          documentKey: DOC_KEY,
          types: edits.some((e) => e.uniqueId === TYPE_REF.stableTargetId)
            ? [
                {
                  uniqueId: TYPE_REF.stableTargetId,
                  name: "HeatRecoveryUnit: Heat Recovery Unit (HRU)",
                  affectedCount: 37,
                  placedUniqueIds: Array.from({ length: 37 }, (_, i) => `u-${i + 1}`),
                },
              ]
            : [],
          results: edits.map((e, index) => {
            const cur = targetOf(e.uniqueId, e.parameterId);
            if (
              !e.clear &&
              !String(e.value ?? "").trim() &&
              (cur.storageType === "Double" || cur.storageType === "Integer")
            )
              return {
                index,
                ok: false,
                current: cur,
                code: "invalid-value",
                error: `A value is required for ${cur.storageType} parameter '${cur.parameterName}'.`,
              };
            return { index, ok: true, current: cur };
          }),
        });
      }
      if (key === "revit.apply.parameter-values") {
        const req = payload as NativeApply;
        const results = req.edits.map((e, index) => {
          const was = targetOf(e.uniqueId, e.parameterId);
          if (e.uniqueId === TYPE_REF.stableTargetId) state.typeVal = String(e.value ?? "");
          else if (e.uniqueId === "inst-fit-1") state.inst1 = String(e.value ?? "");
          else if (e.uniqueId === "inst-fit-2") state.inst2 = String(e.value ?? "");
          else if (e.uniqueId === "inst-fit-3") state.inst3 = String(e.value ?? "");
          return {
            index,
            ok: true,
            current: was,
            kept: targetOf(e.uniqueId, e.parameterId),
            canPutBack: true,
          };
        });
        return ok({ dryRun: false, documentKey: DOC_KEY, applied: results.length, results }, true);
      }
      return jsonReply({ requestId, key, verdict: "failed", code: "Unavailable" }, 409);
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
    width: 1600,
    height: 1000,
    deviceScaleFactor: 1,
    mobile: false,
  });
  const input = gestures(page);
  const editCell = async (sel: string, val: string) => {
    await expect.poll(() => input.click(sel)).toMatchObject({ outcome: "done" });
    await expect.poll(() => input.press("Enter")).toMatchObject({ outcome: "done" });
    await expect
      .poll(() => input.type(".pe-grid-cell input", val, { replace: true }))
      .toMatchObject({ outcome: "done" });
    await expect.poll(() => input.press("Enter")).toMatchObject({ outcome: "done" });
  };
  const measureCell = (sel: string) =>
    page.evaluate((s) => {
      const cell = document.querySelector<HTMLElement>(s);
      if (!cell) return null;
      const cr = cell.getBoundingClientRect();
      const oldEl = cell.querySelector<HTMLElement>(".pe-grid-cell-old");
      const arrowEl = cell.querySelector<HTMLElement>(".pe-grid-cell-arrow");
      const valEl = cell.querySelector<HTMLElement>(".pe-grid-cell-value");
      const propEl = cell.querySelector<HTMLElement>(".pe-grid-cell-proposal");
      return {
        cellWidth: Math.round(cr.width),
        hint: cell.dataset.hint ?? "",
        contest: "contest" in cell.dataset,
        oldWidth: oldEl ? Math.round(oldEl.getBoundingClientRect().width) : null,
        oldClipped: oldEl ? oldEl.scrollWidth > oldEl.clientWidth : null,
        arrowWidth: arrowEl ? Math.round(arrowEl.getBoundingClientRect().width) : null,
        arrowInside: arrowEl ? arrowEl.getBoundingClientRect().right <= cr.right + 1 : null,
        valText: valEl?.textContent ?? "",
        valWidth: valEl ? Math.round(valEl.getBoundingClientRect().width) : null,
        valClipped: valEl ? valEl.scrollWidth > valEl.clientWidth : null,
        valInside: valEl ? valEl.getBoundingClientRect().right <= cr.right + 1 : null,
        valColor: valEl ? getComputedStyle(valEl).color : null,
        valWeight: valEl ? Number(getComputedStyle(valEl).fontWeight) : null,
        propWidth: propEl ? Math.round(propEl.getBoundingClientRect().width) : null,
        propColor: propEl ? getComputedStyle(propEl).color : null,
        cellBg: getComputedStyle(cell).backgroundColor,
      };
    }, sel);

  await page.send("Page.navigate", { url: `${host.baseUrl}/schedules?target=${DOC_KEY}` });
  await expect
    .poll(() => measureCell('[data-grid-cell="0:1"]'))
    .toMatchObject({ valText: "orig-very-long-type-comment-text" });

  await editCell('[data-grid-cell="0:1"]', "S13-TYPE-B");
  await editCell('[data-grid-cell="0:2"]', "HUMAN-WINS");
  await editCell('[data-grid-cell="1:2"]', "VERY-LONG-STAGED-NEW-VALUE-EXCEEDING-CELL");

  const rev = await storedRevision(pea, [
    [TYPE_REF, "S13-TYPE-B"],
    [INST[0]!, "HUMAN-WINS"],
    [INST[1]!, "VERY-LONG-STAGED-NEW-VALUE-EXCEEDING-CELL"],
  ]);
  const staged = await runCells(pea, "parameter-values", rev, {
    edits: [
      { target: { at: "parameter", canonical: INST[0]! }, text: "PEA-ALT-VALUE" },
      { target: { at: "parameter", canonical: INST[2]! }, text: "S13-PEA-PROP" },
    ],
  });
  try {
    expect(staged.parsed, staged.text).toMatchObject({ status: "succeeded", result: { ok: true } });
    await expect
      .poll(() => measureCell('[data-grid-cell="0:2"]'))
      .toMatchObject({ valText: "HUMAN-WINS", contest: true });
  } catch (cause) {
    const { doc, handle } = await readParameterWork(pea);
    const hostCell = doc.targets[canonicalTargetKey(INST[0]!)];
    const pageCell = await measureCell('[data-grid-cell="0:2"]');
    throw new Error(JSON.stringify({ revision: handle.revision, hostCell, pageCell }), { cause });
  }

  const mType = (await measureCell('[data-grid-cell="0:1"]'))!;
  expect(mType.valText).toBe("S13-TYPE-B");
  expect(mType.valClipped).toBe(false);
  expect(mType.valInside).toBe(true);
  expect(mType.arrowWidth).toBeGreaterThan(0);
  expect(mType.arrowInside).toBe(true);
  expect(mType.hint).toContain("orig-very-long-type-comment-text");

  const mContest = (await measureCell('[data-grid-cell="0:2"]'))!;
  expect(mContest.valText).toBe("HUMAN-WINS");
  expect(mContest.valClipped).toBe(false);
  expect(mContest.valInside).toBe(true);
  expect(mContest.arrowWidth).toBeGreaterThan(0);
  expect(mContest.arrowInside).toBe(true);
  expect(mContest.hint).toContain("orig-inst-1-note");
  expect(mContest.hint).toContain("PEA-ALT-VALUE");

  const mLong = (await measureCell('[data-grid-cell="1:2"]'))!;
  expect(mLong.valText).toBe("VERY-LONG-STAGED-NEW-VALUE-EXCEEDING-CELL");
  expect(mLong.oldWidth).toBe(0);
  expect(mLong.arrowWidth).toBeGreaterThan(0);
  expect(mLong.arrowInside).toBe(true);
  expect(mLong.valClipped).toBe(true);
  expect(mLong.valInside).toBe(true);
  expect(mLong.hint).toContain("orig-inst-2-very-long-value");

  const mProp = (await measureCell('[data-grid-cell="2:2"]'))!;
  expect(mProp.valText).toBe("S13-PEA-PROP");
  expect(mProp.valClipped).toBe(false);
  expect(mProp.valInside).toBe(true);
  expect(mProp.arrowWidth).toBeGreaterThan(0);
  expect(mProp.hint).toContain("orig-inst-3-long-value");

  expect(mContest.valColor).toBe(mType.valColor);
  expect(mContest.valColor).not.toBe(mProp.valColor);
  expect(mContest.valWeight).toBeGreaterThanOrEqual(600);
  expect(mContest.propColor).toBe(mProp.valColor);
  expect(mContest.cellBg).toBe(mProp.cellBg);
  expect(mContest.cellBg).not.toBe(mType.cellBg);

  await expect
    .poll(() => input.click({ role: "button", name: /^Reject .*EQ-01/ }))
    .toMatchObject({ outcome: "done" });
  await expect
    .poll(() => input.click({ role: "button", name: /^Reject .*EQ-03/ }))
    .toMatchObject({ outcome: "done" });
  await expect
    .poll(() => input.click({ role: "button", name: "Write to Revit" }))
    .toMatchObject({ outcome: "done" });
  await expect
    .poll(() => input.click({ role: "button", name: "apply" }))
    .toMatchObject({ outcome: "done" });

  await expect
    .poll(() => measureCell('[data-grid-cell="0:1"]'))
    .toMatchObject({ valText: "S13-TYPE-B", oldWidth: null });
  await expect
    .poll(() =>
      page.evaluate(() => {
        const out = document.querySelector<HTMLElement>(".pe-band-row > :nth-child(2) > output");
        const span = out?.querySelector<HTMLElement>("[data-cut]");
        const pane = document.querySelector<HTMLElement>(
          '[data-pane="evidence"], [aria-label="Review & evidence"]',
        );
        const decOut = pane?.querySelector<HTMLElement>("output");
        return {
          receiptText: span?.textContent ?? "",
          receiptClipped: span ? span.scrollWidth > span.clientWidth : null,
          decOverflow:
            pane && decOut
              ? decOut.getBoundingClientRect().right > pane.getBoundingClientRect().right + 2
              : false,
        };
      }),
    )
    .toMatchObject({ receiptText: "3 committed", receiptClipped: false, decOverflow: false });
}, 120_000);

test("Chromium: locked Sheet type cell carrying reach hint keeps lock reason visible (and first when drafted)", async () => {
  assertWebBuilt();
  const world = createSheetWorld();
  const { host, page, input, paramWork } = await openSheetHost(world);
  const hintOf = () =>
    page.evaluate(
      () =>
        document.querySelector<HTMLElement>('[data-grid-cell="0:1"]')?.getAttribute("data-hint") ??
        null,
    );
  const flowWorkCount = async () =>
    Object.values((await paramWork()).doc.targets ?? {}).filter((t) => Boolean(t.edit)).length;

  await page.send("Page.navigate", { url: `${host.baseUrl}/schedules?target=${DOC_KEY}` });
  await expect
    .poll(hintOf)
    .toBe("Type parameter · Flow on EF: changes all 6 placed instances (6 shown)");

  const work = await holdRequests(page, "*/pe/route-state/parameter-values*");
  await page.send("Page.reload");
  await work.asked();
  await expect.poll(() => input.click('[data-grid-cell="0:1"]')).toMatchObject({ outcome: "done" });
  await expect.poll(hintOf).toBe("Reading Parameter Values Work…");
  for (const key of ["4", "5", "0", "Enter"]) await input.press(key);
  expect(await flowWorkCount()).toBe(0);
  await work.stop();
  await expect
    .poll(hintOf)
    .toBe("Type parameter · Flow on EF: changes all 6 placed instances (6 shown)");

  await expect.poll(() => input.click('[data-grid-cell="0:1"]')).toMatchObject({ outcome: "done" });
  await input.press("Enter");
  await expect
    .poll(() => input.type(".pe-grid-cell input", "450", { replace: true }))
    .toMatchObject({ outcome: "done" });
  await input.press("Enter");
  await expect.poll(flowWorkCount).toBe(1);
  await expect
    .poll(hintOf)
    .toBe(
      "Staged by You · was 500 CFM · Type parameter · Flow on EF: changes all 6 placed instances (6 shown)",
    );

  world.model.locked = true;
  await expect
    .poll(() => input.click({ role: "button", name: "Refresh" }))
    .toMatchObject({ outcome: "done" });
  await expect
    .poll(hintOf)
    .toBe(
      "Grouped member is locked · Staged by You · was 500 CFM · Type parameter · Flow on EF: changes all 6 placed instances (6 shown)",
    );
}, 120_000);

test("Chromium: W27 live proof dry-run replays detail assertion and drives 525 CFM cell edit through Apply on local Host", async () => {
  assertWebBuilt();
  let cfm = 300;
  const targetOf = () => ({
    documentKey: DOC_KEY,
    elementId: 1365188,
    uniqueId: "ee75abd3-0b00-4374-8f65-b8d52f0bb76e-0014d4c4",
    elementLabel: "W27-01",
    parameterId: 1545680,
    parameterName: "W27_Flow",
    scope: "instance" as const,
    storageType: "Double" as const,
    isReadOnly: false,
    hasValue: true,
    rawValue: String(cfm / 60),
    displayValue: `${cfm} CFM`,
    displayUnit: {
      specTypeId: "autodesk.spec.aec.hvac:airFlow-2.0.0",
      typeId: "autodesk.unit.unit:cubicFeetPerMinute-1.0.1",
      label: "Cubic feet per minute",
      symbol: "CFM",
    },
  });
  const detailOf = (edits: NativeApply["edits"]) => ({
    dryRun: true,
    applied: 0,
    documentKey: DOC_KEY,
    types: [],
    results: edits.map((edit, index) => {
      const current = targetOf();
      if (!edit.clear && !String(edit.value ?? "").trim())
        return {
          index,
          ok: false,
          current,
          code: "invalid-value" as const,
          error: "A value is required for Double parameter 'W27_Flow'.",
        };
      return { index, ok: true, current };
    }),
  });
  assertW27RawDetail({
    result: {
      verdict: "ok",
      mode: "read",
      result: detailOf([
        {
          elementId: 0,
          uniqueId: "ee75abd3-0b00-4374-8f65-b8d52f0bb76e-0014d4c4",
          parameterId: 1545680,
          value: "",
        },
      ]),
    },
  });
  const host = await bootHost({
    webRoot: webClient,
    exchange: (_session, request) => {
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
          ...(mutates && { touched: wrote(["Edit"], { modified: [1365188] }) }),
          result,
        });
      if (key === "host.ops.catalog")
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
      if (key === "revit.catalog.schedules")
        return ok({
          documentTitle: "Snowdon",
          entries: [
            {
              scheduleId: 701,
              scheduleUniqueId: "sched-w27",
              name: "W27 Numeric Schedule",
              categoryName: "Mechanical Equipment",
              visibleBodyRowCount: 1,
              isPlacedOnSheet: false,
              isTemplate: false,
            },
          ],
        });
      if (key === "revit.detail.schedules") {
        const cur = targetOf();
        return ok({
          documentTitle: "Snowdon",
          entries: [
            {
              scheduleId: 701,
              scheduleUniqueId: "sched-w27",
              scheduleName: "W27 Numeric Schedule",
              columns: [
                { columnNumber: 0, headerText: "Mark", fieldName: "Mark" },
                { columnNumber: 1, headerText: "W27_Flow", fieldName: "W27_Flow" },
              ],
              rows: [
                {
                  rowNumber: 1,
                  kind: "Data",
                  values: ["W27-01", cur.displayValue],
                  subjectIds: [1365188],
                  bindings: [
                    {
                      columnNumber: 1,
                      targetElementIds: [1365188],
                      parameterName: "W27_Flow",
                      parameterId: 1545680,
                      storageType: "Double",
                      rawValue: cur.rawValue,
                      displayValue: cur.displayValue,
                      isTypeParameter: false,
                      isEditable: true,
                      blocker: "None",
                      targets: [cur],
                      displayUnit: cur.displayUnit,
                    },
                  ],
                },
              ],
            },
          ],
        });
      }
      if (key === "revit.resolve.unit-value") {
        const req = payload as { text?: string };
        const num = Number(
          String(req.text ?? "")
            .replace(/\s*CFM$/i, "")
            .trim(),
        );
        return ok(
          Number.isFinite(num)
            ? { ok: true, value: num, text: String(num), refusal: null }
            : { ok: false, value: null, text: null, refusal: "Bad flow" },
        );
      }
      if (key === "revit.detail.parameter-values") {
        if (!via)
          return jsonReply({ requestId, key, verdict: "failed", code: "InvalidRequest" }, 400);
        return ok(detailOf((payload as NativeApply).edits));
      }
      if (key === "revit.apply.parameter-values") {
        const { edits } = payload as NativeApply;
        const was = targetOf();
        cfm = Number(
          String(edits[0]?.value ?? "")
            .replace(/\s*CFM$/i, "")
            .trim(),
        );
        return ok(
          {
            dryRun: false,
            documentKey: DOC_KEY,
            applied: 1,
            results: [{ index: 0, ok: true, current: was, kept: targetOf(), canPutBack: true }],
          },
          true,
        );
      }
      return jsonReply({ requestId, key, verdict: "failed", code: "Unavailable" }, 409);
    },
  });
  onTestFinished(() => host.close());

  const browser = await openBrowser({ mode: "headless" });
  onTestFinished(() => browser.close());
  const page = await browser.page();
  await page.send("Page.enable");
  await page.send("Page.navigate", {
    url: `${host.baseUrl}/schedules?target=${DOC_KEY}&schedule=701`,
  });
  const finalCell = await driveW27NumericCell(page);
  expect(finalCell.staged).toBeNull();
  expect(finalCell.val).toContain("525");
  expect(cfm).toBe(525);
}, 120_000);

test("Chromium: W23 held browser save succeeds across Pea proposal and unrelated edit, refuses same-cell human conflict with typed text kept", async () => {
  assertWebBuilt();
  const rows = [
    { rowNumber: 1, elementId: 101, uniqueId: "w23-1", mark: "EQ-01", raw: "orig-1" },
    { rowNumber: 2, elementId: 102, uniqueId: "w23-2", mark: "EQ-02", raw: "orig-2" },
    { rowNumber: 3, elementId: 103, uniqueId: "w23-3", mark: "EQ-03", raw: "orig-3" },
  ];
  const canon = (uid: string) => ({
    ownerKind: "element" as const,
    scope: "instance" as const,
    stableTargetId: uid,
    parameterId: 911,
  });
  const targetOf = (uid: string) => {
    const r = rows.find((item) => item.uniqueId === uid)!;
    return {
      documentKey: DOC_KEY,
      elementId: r.elementId,
      uniqueId: r.uniqueId,
      elementLabel: r.mark,
      parameterId: 911,
      parameterName: "Comments",
      scope: "instance" as const,
      storageType: "String" as const,
      isReadOnly: false,
      readOnlyReason: null as string | null,
      hasValue: true,
      rawValue: r.raw,
      displayValue: r.raw,
    };
  };
  const host = await bootHost({
    webRoot: webClient,
    exchange: (_session, request) => {
      const {
        requestId = randomUUID(),
        key,
        body: payload = {},
        target,
        via,
      } = JSON.parse(request.body || "{}");
      const ok = (result: unknown) =>
        jsonReply({ requestId, key, verdict: "ok", ranOn: target, result });
      if (key === "host.ops.catalog")
        return ok({
          hostContractVersion: HOST_CONTRACT_VERSION,
          keys: [
            "host.ops.catalog",
            "revit.catalog.schedules",
            "revit.detail.schedules",
            "revit.detail.parameter-values",
          ],
        });
      if (key === "revit.catalog.schedules")
        return ok({
          documentTitle: "Clinic",
          entries: [
            {
              scheduleId: 703,
              scheduleUniqueId: "sched-w23",
              name: "W23 Schedule",
              categoryName: "Mechanical Equipment",
              visibleBodyRowCount: rows.length,
              isPlacedOnSheet: true,
              isTemplate: false,
            },
          ],
        });
      if (key === "revit.detail.schedules")
        return ok({
          documentTitle: "Clinic",
          entries: [
            {
              scheduleId: 703,
              scheduleUniqueId: "sched-w23",
              scheduleName: "W23 Schedule",
              columns: [
                { columnNumber: 0, headerText: "Mark", fieldName: "Mark" },
                { columnNumber: 1, headerText: "Comments", fieldName: "Comments" },
              ],
              rows: rows.map((r) => {
                const cur = targetOf(r.uniqueId);
                return {
                  rowNumber: r.rowNumber,
                  kind: "Data",
                  values: [r.mark, r.raw],
                  subjectIds: [r.elementId],
                  bindings: [
                    {
                      columnNumber: 1,
                      targetElementIds: [r.elementId],
                      parameterName: "Comments",
                      parameterId: 911,
                      storageType: "String",
                      rawValue: r.raw,
                      displayValue: r.raw,
                      isTypeParameter: false,
                      isEditable: true,
                      blocker: "None",
                      targets: [cur],
                    },
                  ],
                };
              }),
            },
          ],
        });
      if (key === "revit.detail.parameter-values") {
        if (!via)
          return jsonReply({ requestId, key, verdict: "failed", code: "InvalidRequest" }, 400);
        const { edits } = payload as NativeApply;
        return ok({
          dryRun: true,
          applied: 0,
          documentKey: DOC_KEY,
          types: [],
          results: edits.map((e, index) => ({ index, ok: true, current: targetOf(e.uniqueId!) })),
        });
      }
      return jsonReply({ requestId, key, verdict: "failed", code: "Unavailable" }, 409);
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
    width: 1600,
    height: 1000,
    deviceScaleFactor: 1,
    mobile: false,
  });
  const input = gestures(page);
  const editCell = async (sel: string, val: string) => {
    await expect.poll(() => input.click(sel)).toMatchObject({ outcome: "done" });
    await expect.poll(() => input.press("Enter")).toMatchObject({ outcome: "done" });
    await expect
      .poll(() => input.type(".pe-grid-cell input", val, { replace: true }))
      .toMatchObject({ outcome: "done" });
    await expect.poll(() => input.press("Enter")).toMatchObject({ outcome: "done" });
  };
  const cellVal = (sel: string) =>
    page.evaluate(
      (s) => document.querySelector(`${s} .pe-grid-cell-value`)?.textContent ?? null,
      sel,
    );
  const humanEditOnHost = async (uid: string, text: string, rev: number) => {
    const caller = mintContext({ kind: "human", via: "local" });
    try {
      const res = await rawHttp(`${host.baseUrl}/pe/cells/edit`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          [HOST_RUNTIME_SERVICE_HEADER]: host.serviceName,
          [HOST_CONTEXT_HEADER]: reveal(caller),
        },
        body: JSON.stringify({
          seen: [{ key: parameterValuesWork(DOC_KEY), revision: rev }],
          edits: [
            { target: { at: "parameter", canonical: canon(uid) }, text, observed: targetOf(uid) },
          ],
          meta: { surface: { kind: "route", id: "schedules" }, gestureId: randomUUID() },
          label: "Other person edit",
        }),
      });
      expect(res.status, res.text).toBe(200);
      expect(JSON.parse(res.text), res.text).toMatchObject({ ok: true });
    } finally {
      retireContext(caller);
    }
  };
  const readWork = async () =>
    (await runWork(pea, "parameter-values")).parsed.result as {
      handle: { revision: number };
      doc: {
        targets: Record<string, { edit?: { value?: string }; suggestion?: { value?: string } }>;
      };
    };

  await page.send("Page.navigate", { url: `${host.baseUrl}/schedules?target=${DOC_KEY}` });
  await expect.poll(() => cellVal('[data-grid-cell="0:1"]')).toBe("orig-1");

  const holdA = await holdRequests(page, "*/pe/cells/edit*");
  await editCell('[data-grid-cell="0:1"]', "HUMAN-WINS");
  await holdA.asked();
  await editCell('[data-grid-cell="1:1"]', "ROW-2-OK");
  const rBeforePea = (await readWork()).handle.revision;
  const peaRes = await runCells(pea, "parameter-values", rBeforePea, {
    edits: [
      { target: { at: "parameter", canonical: canon("w23-1") }, text: "PEA-ALT" },
      { target: { at: "parameter", canonical: canon("w23-3") }, text: "PEA-ROW-3" },
    ],
  });
  expect(peaRes.parsed, peaRes.text).toMatchObject({ status: "succeeded" });
  await holdA.stop();
  await expect.poll(() => cellVal('[data-grid-cell="0:1"]')).toBe("HUMAN-WINS");
  await expect.poll(() => cellVal('[data-grid-cell="1:1"]')).toBe("ROW-2-OK");
  await expect.poll(() => cellVal('[data-grid-cell="2:1"]')).toBe("PEA-ROW-3");
  const docA = (await readWork()).doc.targets;
  expect(docA[canonicalTargetKey(canon("w23-1"))]?.edit?.value).toBe("HUMAN-WINS");
  expect(docA[canonicalTargetKey(canon("w23-1"))]?.suggestion).toBeUndefined();
  expect(docA[canonicalTargetKey(canon("w23-2"))]?.edit?.value).toBe("ROW-2-OK");
  expect(docA[canonicalTargetKey(canon("w23-3"))]?.suggestion?.value).toBe("PEA-ROW-3");

  const holdB = await holdRequests(page, "*/pe/cells/edit*");
  await editCell('[data-grid-cell="0:1"]', "HUMAN-OVER-UNRELATED");
  await holdB.asked();
  await humanEditOnHost("w23-3", "COWORKER-ROW-3", (await readWork()).handle.revision);
  await holdB.stop();
  await expect.poll(() => cellVal('[data-grid-cell="0:1"]')).toBe("HUMAN-OVER-UNRELATED");
  await expect.poll(() => cellVal('[data-grid-cell="2:1"]')).toBe("COWORKER-ROW-3");

  const holdC = await holdRequests(page, "*/pe/cells/edit*");
  await editCell('[data-grid-cell="0:1"]', "MY-TYPED-VALUE");
  await holdC.asked();
  await humanEditOnHost("w23-1", "COWORKER-SAME-CELL", (await readWork()).handle.revision);
  await holdC.stop();
  await expect
    .poll(() =>
      page.evaluate(() => {
        const el = document.querySelector<HTMLElement>('[data-grid-cell="0:1"]');
        return {
          input: el?.querySelector<HTMLInputElement>("input")?.value ?? null,
          alert: el?.querySelector('[role="alert"]')?.textContent ?? null,
        };
      }),
    )
    .toEqual({
      input: "MY-TYPED-VALUE",
      alert: "This changed while you were working. Review the updated values, then try again.",
    });
  expect((await readWork()).doc.targets[canonicalTargetKey(canon("w23-1"))]?.edit?.value).toBe(
    "COWORKER-SAME-CELL",
  );
}, 120_000);

test("Chromium: W25 post-apply read failure (immediate and quiet) clears hold, shows error, Refresh recovers, and older failed read never clears newer hold", async () => {
  assertWebBuilt();
  let revitValue = "v1";
  let failNextSnapshots = 0;
  let failSnapshot: string | null = null;
  let emitApplyFact = true;
  let holdSnapshot = false;
  let holdApply = false;
  const heldSnapshots: Array<{
    resolve: () => void;
    fail: (msg: string) => void;
  }> = [];
  let onSnapshotEntered: (() => void) | null = null;
  const applyGate: { release: (() => void) | null } = { release: null };
  let onApplyEntered: (() => void) | null = null;

  const host = await bootHost({
    webRoot: webClient,
    exchange: (_session, request) => {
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
          ...(mutates && { touched: wrote(["Edit"], { modified: [101] }) }),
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
            "revit.apply.parameter-values",
          ],
        });
      }
      if (key === "revit.catalog.schedules") {
        return ok({
          documentTitle: "Hospital",
          entries: [
            {
              scheduleId: 506,
              scheduleUniqueId: "sched-w25-fail",
              name: "W25 Fail Schedule",
              categoryName: "Mechanical Equipment",
              visibleBodyRowCount: 1,
              isPlacedOnSheet: true,
              isTemplate: false,
            },
          ],
        });
      }
      if (key === "revit.detail.schedules") {
        const snapReply = (val: string) =>
          ok({
            documentTitle: "Hospital",
            entries: [
              {
                scheduleId: 506,
                scheduleUniqueId: "sched-w25-fail",
                scheduleName: "W25 Fail Schedule",
                columns: [
                  { columnNumber: 0, headerText: "Mark", fieldName: "Mark" },
                  { columnNumber: 1, headerText: "Comments", fieldName: "Comments" },
                ],
                rows: [
                  {
                    rowNumber: 1,
                    kind: "Data",
                    values: ["EQ-01", val],
                    subjectIds: [101],
                    bindings: [
                      {
                        columnNumber: 1,
                        targetElementIds: [101],
                        parameterName: "Comments",
                        parameterId: 911,
                        storageType: "String",
                        rawValue: val,
                        displayValue: val,
                        isTypeParameter: false,
                        isEditable: true,
                        blocker: "None",
                        targets: [
                          {
                            documentKey: DOC_KEY,
                            elementId: 101,
                            uniqueId: "inst-w25-fail-1",
                            elementLabel: "EQ-01",
                            parameterId: 911,
                            parameterName: "Comments",
                            scope: "instance",
                            storageType: "String",
                            isReadOnly: false,
                            hasValue: true,
                            rawValue: val,
                            displayValue: val,
                          },
                        ],
                      },
                    ],
                  },
                ],
              },
            ],
          });
        if (holdSnapshot) {
          return Effect.promise(
            () =>
              new Promise<ReturnType<typeof jsonReply>>((done) => {
                heldSnapshots.push({
                  resolve: () => done(snapReply(revitValue)),
                  fail: (msg) =>
                    done(
                      jsonReply(
                        { requestId, key, verdict: "failed", code: "Unavailable", detail: msg },
                        503,
                      ),
                    ),
                });
                onSnapshotEntered?.();
              }),
          );
        }
        if (failNextSnapshots > 0) {
          failNextSnapshots -= 1;
          return jsonReply(
            {
              requestId,
              key,
              verdict: "failed",
              code: "Unavailable",
              detail: "Transient first read boom",
            },
            503,
          );
        }
        if (failSnapshot) {
          return jsonReply(
            { requestId, key, verdict: "failed", code: "Unavailable", detail: failSnapshot },
            503,
          );
        }
        return snapReply(revitValue);
      }
      if (key === "revit.detail.parameter-values") {
        if (!via)
          return jsonReply({ requestId, key, verdict: "failed", code: "InvalidRequest" }, 400);
        const { edits } = payload as NativeApply;
        return ok({
          dryRun: true,
          applied: 0,
          documentKey: DOC_KEY,
          types: [],
          results: edits.map((_, index) => ({
            index,
            ok: true,
            current: {
              documentKey: DOC_KEY,
              elementId: 101,
              uniqueId: "inst-w25-fail-1",
              elementLabel: "EQ-01",
              parameterId: 911,
              parameterName: "Comments",
              scope: "instance",
              storageType: "String",
              isReadOnly: false,
              hasValue: true,
              rawValue: revitValue,
              displayValue: revitValue,
            },
          })),
        });
      }
      if (key === "revit.apply.parameter-values") {
        const req = payload as NativeApply;
        const doApply = () => {
          const was = {
            documentKey: DOC_KEY,
            elementId: 101,
            uniqueId: "inst-w25-fail-1",
            elementLabel: "EQ-01",
            parameterId: 911,
            parameterName: "Comments",
            scope: "instance",
            storageType: "String",
            isReadOnly: false,
            hasValue: true,
            rawValue: revitValue,
            displayValue: revitValue,
          };
          revitValue = String(req.edits[0]?.value ?? "");
          const kept = { ...was, rawValue: revitValue, displayValue: revitValue };
          return ok(
            {
              dryRun: false,
              documentKey: DOC_KEY,
              applied: 1,
              results: [{ index: 0, ok: true, current: was, kept, canPutBack: true }],
            },
            emitApplyFact,
          );
        };
        if (holdApply) {
          return Effect.promise(
            () =>
              new Promise<ReturnType<typeof jsonReply>>((done) => {
                applyGate.release = () => done(doApply());
                onApplyEntered?.();
              }),
          );
        }
        return doApply();
      }
      return jsonReply({ requestId, key, verdict: "failed", code: "Unavailable" }, 409);
    },
  });
  onTestFinished(() => host.close());

  const browser = await openBrowser({ mode: "headless" });
  onTestFinished(() => browser.close());
  const page = await browser.page();
  await page.send("Page.enable");
  await page.send("Emulation.setDeviceMetricsOverride", {
    width: 1600,
    height: 1000,
    deviceScaleFactor: 1,
    mobile: false,
  });
  const input = gestures(page);
  const holdInitialWork = await holdRequests(page, "*/pe/route-state/parameter-values*");
  await page.send("Page.navigate", { url: `${host.baseUrl}/schedules?target=${DOC_KEY}` });
  await holdInitialWork.asked();

  const readUi = () =>
    page.evaluate(() => {
      const el = document.querySelector<HTMLElement>('[data-grid-cell="0:1"]');
      const refresh = document.querySelector<HTMLButtonElement>('button[aria-label="Refresh"]');
      return {
        val: el?.querySelector(".pe-grid-cell-value")?.textContent ?? null,
        staged: el?.getAttribute("data-staged") ?? null,
        pending: el ? "gridPending" in el.dataset : false,
        readonly: el?.getAttribute("aria-readonly") ?? null,
        hint: el?.getAttribute("data-hint") ?? "",
        notice: document.querySelector("[data-grid-notice]")?.textContent ?? null,
        stale: Boolean(refresh?.hasAttribute("data-stale")),
        refreshBusy: refresh ? "busy" in refresh.dataset || refresh.disabled : true,
        body: document.body.innerText.replace(/\s+/g, " "),
      };
    });

  await expect.poll(readUi).toMatchObject({
    val: "v1",
    readonly: "true",
    hint: "Reading Parameter Values Work…",
  });
  await expect.poll(() => input.click('[data-grid-cell="0:1"]')).toMatchObject({ outcome: "done" });
  await page.evaluate(() => {
    const grid = document.querySelector('[role="grid"]')!;
    const dt = new DataTransfer();
    dt.setData("text/plain", "early-paste-before-work");
    grid.dispatchEvent(
      new ClipboardEvent("paste", { clipboardData: dt, bubbles: true, cancelable: true }),
    );
    return true;
  });
  await expect.poll(readUi).toMatchObject({
    val: "v1",
    staged: null,
    notice: "Skipped 1 locked cell (Reading Parameter Values Work…)",
  });
  await holdInitialWork.stop();
  await expect
    .poll(() =>
      readUi().then(
        (u) =>
          u.readonly === null &&
          !u.hint.includes("Reading Parameter Values Work") &&
          /\br0\b/.test(u.body),
      ),
    )
    .toBe(true);
  await input.press("Escape");

  const stageEdit = async (next: string) => {
    await expect
      .poll(() => input.click('[data-grid-cell="0:1"]'))
      .toMatchObject({ outcome: "done" });
    await expect.poll(() => input.press("Enter")).toMatchObject({ outcome: "done" });
    await expect
      .poll(() => input.type(".pe-grid-cell input", next, { replace: true }))
      .toMatchObject({ outcome: "done" });
    await expect.poll(() => input.press("Enter")).toMatchObject({ outcome: "done" });
    await expect.poll(readUi).toMatchObject({ val: next, staged: "human" });
  };

  await expect.poll(readUi).toMatchObject({ val: "v1", pending: false, readonly: null });

  await stageEdit("v2-transient-recover");
  await page.evaluate(() => {
    const cell = document.querySelector<HTMLElement>('[data-grid-cell="0:1"]')!;
    const seen: string[] = [];
    const obs = new MutationObserver(() => {
      const text = cell.querySelector(".pe-grid-cell-value")?.textContent ?? "";
      if (seen.at(-1) !== text) seen.push(text);
    });
    obs.observe(cell, { subtree: true, childList: true, characterData: true, attributes: true });
    (window as unknown as { __w25Frames: string[]; __w25Stop: () => void }).__w25Frames = seen;
    (window as unknown as { __w25Stop: () => void }).__w25Stop = () => obs.disconnect();
    return true;
  });
  failNextSnapshots = 1;
  await expect
    .poll(() => input.click({ role: "button", name: "Write to Revit" }))
    .toMatchObject({ outcome: "done" });
  await expect
    .poll(() => input.click({ role: "button", name: "apply" }))
    .toMatchObject({ outcome: "done" });
  await expect.poll(readUi, { timeout: 10_000 }).toMatchObject({
    val: "v2-transient-recover",
    pending: false,
    staged: null,
    stale: false,
    refreshBusy: false,
  });
  const framesAfterTransient = await page.evaluate(() => {
    (window as unknown as { __w25Stop?: () => void }).__w25Stop?.();
    return (window as unknown as { __w25Frames?: string[] }).__w25Frames ?? [];
  });
  expect(framesAfterTransient).not.toContain("v1");
  expect((await readUi()).body).not.toContain("Transient first read boom");

  await stageEdit("v3-all-reads-fail");
  emitApplyFact = false;
  failSnapshot = "All reads boom";
  await expect
    .poll(() => input.click({ role: "button", name: "Write to Revit" }))
    .toMatchObject({ outcome: "done" });
  await expect
    .poll(() => input.click({ role: "button", name: "apply" }))
    .toMatchObject({ outcome: "done" });
  await expect.poll(readUi, { timeout: 10_000 }).toMatchObject({
    pending: false,
    readonly: null,
    stale: true,
    refreshBusy: false,
    body: expect.stringContaining("All reads boom"),
  });
  expect((await readUi()).hint).not.toContain("reading back from Revit");

  emitApplyFact = true;
  failSnapshot = null;
  await expect
    .poll(() => input.click({ role: "button", name: "Refresh" }))
    .toMatchObject({ outcome: "done" });
  await expect
    .poll(readUi, { timeout: 10_000 })
    .toMatchObject({ val: "v3-all-reads-fail", pending: false, staged: null, stale: false });
  expect((await readUi()).body).not.toContain("All reads boom");

  await stageEdit("v4-newer-hold");
  await expect
    .poll(() => input.click({ role: "button", name: "Write to Revit" }))
    .toMatchObject({ outcome: "done" });
  await expect
    .poll(() => page.evaluate(() => Boolean(document.querySelector('[aria-label="apply"]'))))
    .toBe(true);
  holdSnapshot = true;
  const enteredOlder = new Promise<void>((r) => {
    onSnapshotEntered = r;
  });
  await page.evaluate(() => {
    document.querySelector<HTMLButtonElement>('button[aria-label="Refresh"]')?.click();
    return true;
  });
  await enteredOlder;
  const olderSnap = heldSnapshots.shift()!;

  holdApply = true;
  const enteredNewApply = new Promise<void>((r) => {
    onApplyEntered = r;
  });
  await expect
    .poll(() => input.click({ role: "button", name: "apply" }))
    .toMatchObject({ outcome: "done" });

  olderSnap.fail("Older read boom");
  await enteredNewApply;
  await new Promise((r) => setTimeout(r, 150));

  const enteredPostApply2 = new Promise<void>((r) => {
    onSnapshotEntered = r;
  });
  holdApply = false;
  applyGate.release?.();
  await enteredPostApply2;
  await expect.poll(readUi).toMatchObject({
    val: "v4-newer-hold",
    staged: null,
    pending: true,
    readonly: "true",
    hint: expect.stringContaining("Applied"),
  });

  holdSnapshot = false;
  heldSnapshots.splice(0).forEach((h) => h.resolve());
  await expect
    .poll(readUi, { timeout: 10_000 })
    .toMatchObject({ val: "v4-newer-hold", pending: false, readonly: null, staged: null });
  expect((await readUi()).body).not.toContain("Older read boom");
}, 120_000);
