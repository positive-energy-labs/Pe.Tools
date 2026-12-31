import { gestures, openBrowser, type GestureTarget } from "@pe/browser";
import { canonicalTargetKey } from "@pe/host-contracts/agent";
import type { RevitApplyParameterValues } from "@pe/host-contracts/generated";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { expect, onTestFinished, test } from "vite-plus/test";
import { webClient } from "../../../scripts/web-paths.ts";
import {
  buildS14PasteTsv,
  driveS14Schedules,
  driveColumnUnits,
  type S14PageDriver,
} from "../../../tests/proofs/src/s14-schedules-drive.ts";
import { HOST_CONTRACT_VERSION } from "../src/build-stamp.ts";
import { resolveDesktopHostConfig } from "../src/desktop-config.ts";
import { bootHost, DOC_KEY, jsonReply, openMcpSession } from "./action-host.ts";
import { runCells, runWork } from "./run-helpers.ts";
import { wrote } from "./write-record.ts";

const UNITS = [
  {
    name: "Flow",
    paramId: 910,
    specTypeId: "autodesk.spec.aec.hvac:airFlow-2.0.0",
    typeId: "autodesk.unit.unit:cubicFeetPerMinute-1.0.1",
    symbol: "CFM",
    base: 500,
  },
  {
    name: "ESP",
    paramId: 911,
    specTypeId: "autodesk.spec.aec.hvac:pressure-2.0.0",
    typeId: "autodesk.unit.unit:inchesOfWater60DegreesFahrenheit-1.0.1",
    symbol: "in.wg",
    base: 1.5,
  },
  {
    name: "Coil Flow",
    paramId: 912,
    specTypeId: "autodesk.spec.aec.piping:flow-2.0.0",
    typeId: "autodesk.unit.unit:usGallonsPerMinute-1.0.1",
    symbol: "GPM",
    base: 20,
  },
  {
    name: "Coil Head",
    paramId: 913,
    specTypeId: "autodesk.spec.aec.piping:pressure-2.0.0",
    typeId: "autodesk.unit.unit:feetOfWater39Point2DegreesFahrenheit-1.0.1",
    symbol: "ft",
    base: 30,
  },
  {
    name: "Width",
    paramId: 914,
    specTypeId: "autodesk.spec.aec:length-2.0.0",
    typeId: "autodesk.unit.unit:inches-1.0.1",
    symbol: "in",
    base: 24,
  },
  {
    name: "Height",
    paramId: 915,
    specTypeId: "autodesk.spec.aec:length-2.0.0",
    typeId: "autodesk.unit.unit:inches-1.0.1",
    symbol: "in",
    base: 18,
  },
] as const;

type NativeApply = RevitApplyParameterValues.Req.Request;

function assertWebBuilt() {
  const owner = join(webClient, "pe-web-build.json");
  expect(
    existsSync(owner) && (JSON.parse(readFileSync(owner, "utf8")) as { service: string }).service,
    `Run 'PE_WEB_CHECKOUT_HOST=1 pnpm --dir ts --filter @pe/web build' first (${webClient})`,
  ).toBe(resolveDesktopHostConfig().serviceName);
}

test("Chromium: 40 measured cells over 7 rows paste and read back", async () => {
  assertWebBuilt();
  const rows = Array.from({ length: 7 }, (_, r) => ({
    rowNumber: r + 1,
    elementId: 1001 + r,
    uniqueId: `ahu-${r + 1}`,
    mark: `AHU-${r + 1}`,
  }));
  const held = new Map<string, string>();
  for (const row of rows) {
    for (const u of UNITS) held.set(`${row.uniqueId}:${u.paramId}`, String(u.base));
  }
  const counts = { unitResolve: 0, detailParam: 0, applyParam: 0 };

  const targetOf = (uid: string, paramId: number) => {
    const row = rows.find((r) => r.uniqueId === uid)!;
    const u = UNITS.find((item) => item.paramId === paramId)!;
    const raw = held.get(`${uid}:${paramId}`)!;
    return {
      documentKey: DOC_KEY,
      elementId: row.elementId,
      uniqueId: row.uniqueId,
      elementLabel: row.mark,
      parameterId: u.paramId,
      parameterName: u.name,
      scope: "instance" as const,
      storageType: "Double" as const,
      isReadOnly: false,
      readOnlyReason: null as string | null,
      hasValue: true,
      rawValue: raw,
      displayValue: `${raw} ${u.symbol}`,
      displayUnit: { specTypeId: u.specTypeId, typeId: u.typeId, symbol: u.symbol },
    };
  };

  const parseOne = (text: string) => {
    const num = Number(text.trim().replace(/\s*(CFM|in\.wg|GPM|ft|in)$/i, ""));
    if (Number.isFinite(num)) return { ok: true, value: num, text: String(num), refusal: null };
    return {
      ok: false,
      value: null,
      text: null,
      refusal:
        text.trim() === "bad-esp"
          ? "Pressure must be numeric"
          : 'Enter a value or a formula starting with "=".',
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
          ...(mutates && { touched: wrote(["Edit"], { modified: rows.map((r) => r.elementId) }) }),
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
          documentTitle: "Hospital",
          entries: [
            {
              scheduleId: 601,
              scheduleUniqueId: "sched-ahu-40",
              name: "AHU Schedule",
              categoryName: "Mechanical Equipment",
              visibleBodyRowCount: rows.length,
              isPlacedOnSheet: true,
              isTemplate: false,
            },
          ],
        });
      }
      if (key === "revit.detail.schedules") {
        return ok({
          documentTitle: "Hospital",
          entries: [
            {
              scheduleId: 601,
              scheduleUniqueId: "sched-ahu-40",
              scheduleName: "AHU Schedule",
              columns: [
                { columnNumber: 0, headerText: "Mark", fieldName: "Mark" },
                ...UNITS.map((u, i) => ({
                  columnNumber: i + 1,
                  headerText: u.name,
                  fieldName: u.name,
                })),
              ],
              rows: rows.map((row) => ({
                rowNumber: row.rowNumber,
                kind: "Data",
                values: [
                  row.mark,
                  ...UNITS.map((u) => `${held.get(`${row.uniqueId}:${u.paramId}`)} ${u.symbol}`),
                ],
                subjectIds: [row.elementId],
                bindings: [
                  {
                    columnNumber: 0,
                    targetElementIds: [row.elementId],
                    parameterName: "Mark",
                    parameterId: 801,
                    storageType: "String",
                    rawValue: row.mark,
                    displayValue: row.mark,
                    isTypeParameter: false,
                    isEditable: false,
                    blocker: "ReadOnly",
                    targets: [
                      {
                        documentKey: DOC_KEY,
                        elementId: row.elementId,
                        uniqueId: row.uniqueId,
                        elementLabel: row.mark,
                        parameterId: 801,
                        parameterName: "Mark",
                        scope: "instance",
                        storageType: "String",
                        isReadOnly: true,
                        hasValue: true,
                        rawValue: row.mark,
                        displayValue: row.mark,
                      },
                    ],
                  },
                  ...UNITS.map((u, i) => {
                    const cur = targetOf(row.uniqueId, u.paramId);
                    return {
                      columnNumber: i + 1,
                      targetElementIds: [row.elementId],
                      parameterName: u.name,
                      parameterId: u.paramId,
                      storageType: "Double",
                      rawValue: cur.rawValue,
                      displayValue: cur.displayValue,
                      isTypeParameter: false,
                      isEditable: true,
                      blocker: "None",
                      targets: [cur],
                      displayUnit: cur.displayUnit,
                    };
                  }),
                ],
              })),
            },
          ],
        });
      }
      if (key === "revit.resolve.unit-value") {
        counts.unitResolve += 1;
        const req = payload as { text?: string; items?: readonly { text: string }[] };
        if (Array.isArray(req.items)) {
          return ok({
            ok: true,
            value: null,
            text: null,
            refusal: null,
            results: req.items.map((item) => parseOne(item.text)),
          });
        }
        return ok(parseOne(String(req.text ?? "")));
      }
      if (key === "revit.detail.parameter-values") {
        if (!via)
          return jsonReply({ requestId, key, verdict: "failed", code: "InvalidRequest" }, 400);
        counts.detailParam += 1;
        const { edits } = payload as NativeApply;
        return ok({
          dryRun: true,
          applied: 0,
          documentKey: DOC_KEY,
          types: [],
          results: edits.map((edit, index) => {
            const current = targetOf(edit.uniqueId!, edit.parameterId!);
            if (
              !current.isReadOnly &&
              !edit.clear &&
              !String(edit.value ?? "").trim() &&
              current.storageType === "Double"
            )
              return {
                index,
                ok: false,
                current,
                code: "invalid-value",
                error: `A value is required for Double parameter '${current.parameterName}'.`,
              };
            return { index, ok: true, current };
          }),
        });
      }
      if (key === "revit.apply.parameter-values") {
        counts.applyParam += 1;
        const { edits } = payload as NativeApply;
        const results = edits.map((edit, index) => {
          const was = targetOf(edit.uniqueId!, edit.parameterId!);
          held.set(`${edit.uniqueId}:${edit.parameterId}`, String(edit.value));
          return {
            index,
            ok: true,
            current: was,
            kept: targetOf(edit.uniqueId!, edit.parameterId!),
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
  await page.send("Page.navigate", { url: `${host.baseUrl}/schedules?target=${DOC_KEY}` });
  await expect
    .poll(() =>
      page.evaluate(() => {
        const c64 = document.querySelector(
          '[data-grid-cell="6:4"] .pe-grid-cell-value',
        )?.textContent;
        const c01 = document.querySelector('[data-grid-cell="0:1"]');
        return c64 === "30 ft" && Boolean(c01) && c01?.getAttribute("aria-readonly") !== "true";
      }),
    )
    .toBe(true);

  const expected = new Map<string, string>();
  const tsvLines: string[] = [];
  for (let r = 0; r < 7; r++) {
    const cols = r < 6 ? 6 : 4;
    const line: string[] = [];
    for (let c = 0; c < cols; c++) {
      const u = UNITS[c]!;
      const next = String(u.base + (r + 1) * 10 + c);
      line.push(`${next} ${u.symbol}`);
      const key = canonicalTargetKey({
        ownerKind: "element",
        stableTargetId: rows[r]!.uniqueId,
        parameterId: u.paramId,
        scope: "instance",
      });
      expected.set(key, next);
    }
    tsvLines.push(line.join("\t"));
  }
  expect(expected.size).toBe(40);

  await expect.poll(() => input.click('[data-grid-cell="0:1"]')).toMatchObject({ outcome: "done" });
  const t0 = performance.now();
  await page.evaluate((text) => {
    const target = document.activeElement ?? document.querySelector('[role="grid"]')!;
    const dt = new DataTransfer();
    dt.setData("text/plain", text);
    target.dispatchEvent(
      new ClipboardEvent("paste", { clipboardData: dt, bubbles: true, cancelable: true }),
    );
    return true;
  }, tsvLines.join("\n"));

  await expect
    .poll(() => page.evaluate(() => document.querySelectorAll('[data-staged="human"]').length), {
      timeout: 15_000,
    })
    .toBe(40);
  const elapsedMs = Math.round(performance.now() - t0);

  const w = await runWork(pea, "parameter-values");
  const answer = w.parsed.spilled
    ? JSON.parse(readFileSync(String(w.parsed.path), "utf8"))
    : w.parsed;
  const targets = (
    answer.result as { doc: { targets: Record<string, { edit?: { value?: { value?: string } } }> } }
  ).doc.targets;
  expect(counts.unitResolve).toBe(1);
  for (const [k, val] of expected) {
    expect(targets[k]?.edit?.value?.value).toBe(val);
  }

  await expect
    .poll(() => input.click({ role: "button", name: "Write to Revit" }))
    .toMatchObject({ outcome: "done" });
  await expect
    .poll(() => input.click({ role: "button", name: "apply" }))
    .toMatchObject({ outcome: "done" });
  await expect.poll(() => counts.applyParam).toBe(1);
  for (let r = 0; r < 7; r++) {
    const cols = r < 6 ? 6 : 4;
    for (let c = 0; c < cols; c++) {
      const u = UNITS[c]!;
      const next = String(u.base + (r + 1) * 10 + c);
      expect(held.get(`${rows[r]!.uniqueId}:${u.paramId}`)).toBe(next);
    }
  }
  await expect
    .poll(() =>
      page.evaluate(() => ({
        staged: document.querySelectorAll('[data-staged="human"]').length,
        pending: document.querySelectorAll("[data-grid-pending]").length,
        lastVal:
          document.querySelector('[data-grid-cell="6:4"] .pe-grid-cell-value')?.textContent ?? "",
      })),
    )
    .toEqual({ staged: 0, pending: 0, lastVal: "103 ft" });

  console.log(
    "S14_PASTE_40_METRICS:",
    JSON.stringify({ cells: expected.size, rows: 7, elapsedMs, counts }),
  );

  const pasteAt = async (cell: string, text: string) => {
    await expect
      .poll(() => input.click(`[data-grid-cell="${cell}"]`))
      .toMatchObject({
        outcome: "done",
      });
    await page.evaluate((payload) => {
      const target = document.activeElement ?? document.querySelector('[role="grid"]')!;
      const dt = new DataTransfer();
      dt.setData("text/plain", payload);
      target.dispatchEvent(
        new ClipboardEvent("paste", { clipboardData: dt, bubbles: true, cancelable: true }),
      );
      return true;
    }, text);
  };

  const beforePartialUnitCalls = counts.unitResolve;
  await pasteAt("0:0", "LOCKED-MARK\t777 CFM\t\tnot-a-flow\nLOCKED-2\t778 CFM\t2.5 in.wg");
  await expect
    .poll(() =>
      page.evaluate(() => ({
        notice: document.querySelector("[data-grid-notice]")?.textContent ?? "",
        refused: Boolean(
          document.querySelector('[data-grid-cell="0:3"]')?.hasAttribute("data-grid-refused"),
        ),
        alert: document.querySelector(".pe-grid-refusal-note")?.textContent ?? "",
        c01:
          document.querySelector('[data-grid-cell="0:1"] .pe-grid-cell-value')?.textContent ?? null,
        c02:
          document.querySelector('[data-grid-cell="0:2"] .pe-grid-cell-value')?.textContent ?? null,
        c11:
          document.querySelector('[data-grid-cell="1:1"] .pe-grid-cell-value')?.textContent ?? null,
        c12:
          document.querySelector('[data-grid-cell="1:2"] .pe-grid-cell-value')?.textContent ?? null,
        stagedCount: document.querySelectorAll('[data-staged="human"]').length,
      })),
    )
    .toMatchObject({
      notice: expect.stringContaining("Skipped 2 locked cells"),
      refused: true,
      alert: expect.stringContaining("not-a-flow"),
      c01: "777 CFM",
      c02: "12.5 in.wg",
      c11: "778 CFM",
      c12: "2.5 in.wg",
      stagedCount: 3,
    });
  expect(counts.unitResolve - beforePartialUnitCalls).toBe(1);
  await input.press("Escape");
  await input.press("Escape");

  await expect.poll(() => input.click('[data-grid-cell="0:1"]')).toMatchObject({ outcome: "done" });
  await input.press("Shift+ArrowDown");
  await input.press("Shift+ArrowDown");
  await input.press("Control+d");
  await expect
    .poll(() =>
      page.evaluate(() => [
        document.querySelector('[data-grid-cell="1:1"] .pe-grid-cell-value')?.textContent ?? null,
        document.querySelector('[data-grid-cell="2:1"] .pe-grid-cell-value')?.textContent ?? null,
      ]),
    )
    .toEqual(["777 CFM", "777 CFM"]);

  await expect.poll(() => input.click('[data-grid-cell="0:5"]')).toMatchObject({ outcome: "done" });
  await input.press("Shift+ArrowRight");
  await input.press("Control+r");
  await expect
    .poll(() =>
      page.evaluate(
        () =>
          document.querySelector('[data-grid-cell="0:6"] .pe-grid-cell-value')?.textContent ?? null,
      ),
    )
    .toBe("38 in");
}, 120_000);

test("Chromium: S14 live proof dry-run", () => rehearse(false), 120_000);
test("Chromium: column overrides dry-run", () => rehearse(true), 120_000);

async function rehearse(overrides: boolean) {
  assertWebBuilt();
  const LIVE_COLS = [
    {
      name: "S14_Flow_A",
      paramId: 1545681,
      guid: "6a4f0a11-7e5c-4c30-a111-000000000001",
      specTypeId: "autodesk.spec.aec.hvac:airFlow-2.0.0",
      typeId: "autodesk.unit.unit:cubicFeetPerMinute-1.0.1",
      symbol: "CFM",
      label: "Cubic feet per minute",
    },
    {
      name: "S14_Flow_B",
      paramId: 1545682,
      guid: "6a4f0a11-7e5c-4c30-a111-000000000002",
      specTypeId: "autodesk.spec.aec.hvac:airFlow-2.0.0",
      typeId: "autodesk.unit.unit:cubicFeetPerMinute-1.0.1",
      symbol: "CFM",
      label: "Cubic feet per minute",
    },
    {
      name: "S14_Len_A",
      paramId: 1545683,
      guid: "6a4f0a11-7e5c-4c30-a111-000000000003",
      specTypeId: "autodesk.spec.aec:length-2.0.0",
      typeId: "autodesk.unit.unit:feetFractionalInches-1.0.1",
      symbol: null as string | null,
      label: "Feet and fractional inches",
    },
    {
      name: "S14_Len_B",
      paramId: 1545684,
      guid: "6a4f0a11-7e5c-4c30-a111-000000000004",
      specTypeId: "autodesk.spec.aec:length-2.0.0",
      typeId: "autodesk.unit.unit:feetFractionalInches-1.0.1",
      symbol: null as string | null,
      label: "Feet and fractional inches",
    },
    {
      name: "S14_Press_A",
      paramId: 1545685,
      guid: "6a4f0a11-7e5c-4c30-a111-000000000005",
      specTypeId: "autodesk.spec.aec.hvac:pressure-2.0.0",
      typeId: "autodesk.unit.unit:inchesOfWater60DegreesFahrenheit-1.0.1",
      symbol: "in-wg",
      label: "in-wg",
    },
    {
      name: "S14_Press_B",
      paramId: 1545686,
      guid: "6a4f0a11-7e5c-4c30-a111-000000000006",
      specTypeId: "autodesk.spec.aec.hvac:pressure-2.0.0",
      typeId: "autodesk.unit.unit:inchesOfWater60DegreesFahrenheit-1.0.1",
      symbol: "in-wg",
      label: "in-wg",
    },
  ] as const;

  const rows = Array.from({ length: 7 }, (_, i) => ({
    rowNumber: i + 1,
    elementId: 2001 + i,
    uniqueId: `s14-inst-${i + 1}`,
    mark: `S14-0${i + 1}`,
  }));
  const comments = new Map(rows.map((r, i) => [r.uniqueId, `orig-c-${i + 1}`]));
  const nums = new Map<string, string>();
  for (const r of rows) for (const c of LIVE_COLS) nums.set(`${r.uniqueId}:${c.paramId}`, "3");
  if (overrides) {
    nums.set("s14-inst-3:1545681", "300");
    nums.set("s14-inst-6:1545681", "100");
  }
  const wireLog: Array<{ itemCount: number }> = [];

  const commentsTargetOf = (uid: string) => {
    const row = rows.find((r) => r.uniqueId === uid)!;
    const val = comments.get(uid)!;
    return {
      documentKey: DOC_KEY,
      elementId: row.elementId,
      uniqueId: row.uniqueId,
      elementLabel: row.mark,
      parameterId: -1010106,
      parameterName: "Comments",
      scope: "instance" as const,
      storageType: "String" as const,
      isReadOnly: false,
      readOnlyReason: null as string | null,
      hasValue: true,
      rawValue: val,
      displayValue: val,
    };
  };
  const numTargetOf = (uid: string, paramId: number) => {
    const row = rows.find((r) => r.uniqueId === uid)!;
    const col = LIVE_COLS.find((c) => c.paramId === paramId)!;
    const val = nums.get(`${uid}:${paramId}`)!;
    return {
      documentKey: DOC_KEY,
      elementId: row.elementId,
      uniqueId: row.uniqueId,
      elementLabel: row.mark,
      parameterId: col.paramId,
      parameterName: col.name,
      scope: "instance" as const,
      storageType: "Double" as const,
      isReadOnly: false,
      readOnlyReason: null as string | null,
      hasValue: true,
      rawValue: val,
      displayValue: col.symbol ? `${val} ${col.symbol}` : `${val}' - 0"`,
      displayUnit: {
        specTypeId: col.specTypeId,
        typeId: col.typeId,
        symbol: col.symbol,
        label: col.label,
      },
    };
  };
  const targetOf = (uid: string, paramId: number) =>
    paramId === -1010106 ? commentsTargetOf(uid) : numTargetOf(uid, paramId);

  const parseOne = (text: string) => {
    const num = Number(text.trim().replace(/\s*(CFM|L\/s|in-wg|ft|in)$/i, ""));
    return Number.isFinite(num)
      ? { ok: true, value: num, text: String(num), refusal: null }
      : { ok: false, value: null, text: null, refusal: `Revit could not read '${text}'` };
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
          ...(mutates && {
            touched: wrote(["Edit"], { modified: rows.map((r) => r.elementId) }),
          }),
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
              scheduleId: 777,
              scheduleUniqueId: "sched-s14-live-sim",
              name: "S14 Fast Schedule",
              categoryName: "Mechanical Equipment",
              visibleBodyRowCount: 7,
              isPlacedOnSheet: false,
              isTemplate: false,
            },
          ],
        });
      if (key === "revit.detail.schedules")
        return ok({
          documentTitle: "Snowdon",
          entries: [
            {
              scheduleId: 777,
              scheduleUniqueId: "sched-s14-live-sim",
              scheduleName: "S14 Fast Schedule",
              columns: [
                { columnNumber: 0, headerText: "Mark", fieldName: "Mark" },
                { columnNumber: 1, headerText: "Comments", fieldName: "Comments" },
                ...LIVE_COLS.map((c, idx) => ({
                  columnNumber: idx + 2,
                  headerText: c.name,
                  fieldName: c.name,
                })),
                { columnNumber: 8, headerText: "Count", fieldName: "Count" },
              ],
              rows: rows.map((row) => {
                const comm = commentsTargetOf(row.uniqueId);
                return {
                  rowNumber: row.rowNumber,
                  kind: "Data",
                  values: [
                    row.mark,
                    comm.displayValue,
                    ...LIVE_COLS.map((c) => numTargetOf(row.uniqueId, c.paramId).displayValue),
                    "1",
                  ],
                  subjectIds: [row.elementId],
                  bindings: [
                    {
                      columnNumber: 1,
                      targetElementIds: [row.elementId],
                      parameterName: "Comments",
                      parameterId: -1010106,
                      storageType: "String",
                      rawValue: comm.rawValue,
                      displayValue: comm.displayValue,
                      isTypeParameter: false,
                      isEditable: true,
                      blocker: "None",
                      targets: [comm],
                    },
                    ...LIVE_COLS.map((c, idx) => {
                      const cur = numTargetOf(row.uniqueId, c.paramId);
                      return {
                        columnNumber: idx + 2,
                        targetElementIds: [row.elementId],
                        parameterName: c.name,
                        parameterId: c.paramId,
                        storageType: "Double",
                        rawValue: cur.rawValue,
                        displayValue: cur.displayValue,
                        isTypeParameter: false,
                        isEditable: true,
                        blocker: "None",
                        targets: [cur],
                        displayUnit:
                          overrides && idx === 2
                            ? {
                                ...cur.displayUnit,
                                typeId: "autodesk.unit.unit:inches-1.0.1",
                                label: "Inches",
                                symbol: "in",
                              }
                            : cur.displayUnit,
                      };
                    }),
                    {
                      columnNumber: 8,
                      targetElementIds: [],
                      parameterName: "Count",
                      parameterId: null,
                      storageType: "Integer",
                      rawValue: "1",
                      displayValue: "1",
                      isTypeParameter: false,
                      isEditable: false,
                      blocker: "ReadOnly",
                      blockerReason: "The Count field does not belong to the scheduled element.",
                      targets: [],
                    },
                  ],
                };
              }),
            },
          ],
        });
      if (key === "revit.resolve.unit-value") {
        const req = payload as { text?: string; items?: readonly { text: string }[] };
        if (Array.isArray(req.items)) {
          wireLog.push({ itemCount: req.items.length });
          return ok({
            ok: true,
            value: null,
            text: null,
            refusal: null,
            results: req.items.map((item) => parseOne(item.text)),
          });
        }
        wireLog.push({ itemCount: 1 });
        return ok(parseOne(String(req.text ?? "")));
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
          results: edits.map((edit, index) => {
            const current = targetOf(edit.uniqueId!, edit.parameterId!);
            if (!edit.clear && !String(edit.value ?? "").trim() && current.storageType === "Double")
              return {
                index,
                ok: false,
                current,
                code: "invalid-value",
                error: `A value is required for Double parameter '${current.parameterName}'.`,
              };
            return { index, ok: true, current };
          }),
        });
      }
      if (key === "revit.apply.parameter-values") {
        const { edits } = payload as NativeApply;
        const results = edits.map((edit, index) => {
          const was = targetOf(edit.uniqueId!, edit.parameterId!);
          if (edit.parameterId === -1010106) comments.set(edit.uniqueId!, String(edit.value));
          else nums.set(`${edit.uniqueId}:${edit.parameterId}`, String(edit.value));
          return {
            index,
            ok: true,
            current: was,
            kept: targetOf(edit.uniqueId!, edit.parameterId!),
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
  await page.send("Page.navigate", {
    url: `${host.baseUrl}/schedules?target=${DOC_KEY}&schedule=777`,
  });
  const input = gestures(page);
  const view: S14PageDriver = {
    page,
    click: async (target: GestureTarget) => {
      await expect
        .poll(() => input.click(target), { timeout: 10_000 })
        .toEqual(expect.objectContaining({ outcome: "done" }));
    },
    type: async (target: GestureTarget, value: string, { submit = false } = {}) => {
      await expect
        .poll(() => input.type(target, value, { replace: true }), { timeout: 10_000 })
        .toEqual(expect.objectContaining({ outcome: "done" }));
      if (submit)
        await expect
          .poll(() => input.press("Enter"), { timeout: 10_000 })
          .toEqual(expect.objectContaining({ outcome: "done" }));
    },
    press: async (key: string) => {
      await expect
        .poll(() => input.press(key), { timeout: 10_000 })
        .toEqual(expect.objectContaining({ outcome: "done" }));
    },
    shot: async () => undefined,
  };

  if (overrides) {
    const { staged, preview } = await driveColumnUnits(view);
    expect(staged[2]).toContain("24 in");
    expect(preview).toMatch(/24 (in|Inches)/);
    return;
  }
  const { tsv, expectedPasted } = buildS14PasteTsv(rows, LIVE_COLS, LIVE_COLS);
  const readParamWork = async () => {
    const w = await runWork(pea, "parameter-values");
    const answer = w.parsed.spilled
      ? JSON.parse(readFileSync(String(w.parsed.path), "utf8"))
      : w.parsed;
    return answer.result as {
      handle: { revision: number };
      doc: { targets: Record<string, { edit?: unknown }> };
    };
  };

  const observations = await driveS14Schedules(view, {
    tsv,
    expectedPasted,
    countStagedEdits: async () =>
      Object.values((await readParamWork()).doc.targets).filter((t) => t.edit).length,
    readWireEntries: () => wireLog,
    assertWireBatch: true,
    stagePeaProposalOnRow2: async () => {
      const revBeforeW23 = (await readParamWork()).handle.revision;
      const staged = await runCells(pea, "parameter-values", revBeforeW23, {
        edits: [
          {
            target: {
              at: "parameter",
              canonical: {
                ownerKind: "element",
                stableTargetId: "s14-inst-2",
                parameterId: -1010106,
                scope: "instance",
              },
            },
            text: "PEA-PROP-ROW2",
          },
        ],
      });
      expect(staged.parsed, staged.text).toMatchObject({ status: "succeeded" });
      return revBeforeW23;
    },
    triggerExternalChange: async () => {
      await host.emitDocumentChanged(99);
    },
  });

  expect(observations.externalStale).toBe(true);
  expect(comments.get("s14-inst-1")).toBe("HUMAN-LIVE-W23");
  expect(comments.get("s14-inst-2")).toBe("orig-c-2");
  expect(nums.get("s14-inst-1:1545681")).toBe("510");
  expect(nums.get("s14-inst-2:1545681")).toBe("510");
  expect(nums.get("s14-inst-3:1545681")).toBe("510");
  expect(nums.get("s14-inst-1:1545682")).toBe("3");
  expect(nums.get("s14-inst-1:1545683")).toBe("3");
}

test("Chromium: W31 refusal note never blocks clicks or editors, Escape clears note, move hides note keeping multiple marks, return reopens own reason, fix clears own mark", async () => {
  assertWebBuilt();
  const shotDir = process.env.PE_W31_SHOT_DIR?.trim() || null;
  if (shotDir) mkdirSync(shotDir, { recursive: true });
  const rows = Array.from({ length: 7 }, (_, r) => ({
    rowNumber: r + 1,
    elementId: 2001 + r,
    uniqueId: `w31-ahu-${r + 1}`,
    mark: `AHU-${r + 1}`,
  }));
  const held = new Map<string, string>();
  for (const row of rows) {
    for (const u of UNITS) held.set(`${row.uniqueId}:${u.paramId}`, String(u.base));
  }
  const targetOf = (uid: string, paramId: number) => {
    const row = rows.find((r) => r.uniqueId === uid)!;
    const u = UNITS.find((item) => item.paramId === paramId)!;
    const raw = held.get(`${uid}:${paramId}`)!;
    return {
      documentKey: DOC_KEY,
      elementId: row.elementId,
      uniqueId: row.uniqueId,
      elementLabel: row.mark,
      parameterId: u.paramId,
      parameterName: u.name,
      scope: "instance" as const,
      storageType: "Double" as const,
      isReadOnly: false,
      readOnlyReason: null as string | null,
      hasValue: true,
      rawValue: raw,
      displayValue: `${raw} ${u.symbol}`,
      displayUnit: { specTypeId: u.specTypeId, typeId: u.typeId, symbol: u.symbol },
    };
  };
  const parseOne = (text: string) => {
    const num = Number(text.trim().replace(/\s*(CFM|in\.wg|GPM|ft|in)$/i, ""));
    if (Number.isFinite(num)) return { ok: true, value: num, text: String(num), refusal: null };
    return {
      ok: false,
      value: null,
      text: null,
      refusal:
        text.trim() === "bad-esp"
          ? "Pressure must be numeric"
          : 'Enter a value or a formula starting with "=".',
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
        jsonReply({
          requestId,
          key,
          verdict: "ok",
          ranOn: target,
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
      if (key === "revit.catalog.schedules")
        return ok({
          documentTitle: "Hospital",
          entries: [
            {
              scheduleId: 778,
              scheduleUniqueId: "sched-ahu-w31",
              name: "AHU Schedule",
              categoryName: "Mechanical Equipment",
              visibleBodyRowCount: rows.length,
              isPlacedOnSheet: true,
              isTemplate: false,
            },
          ],
        });
      if (key === "revit.detail.schedules")
        return ok({
          documentTitle: "Hospital",
          entries: [
            {
              scheduleId: 778,
              scheduleUniqueId: "sched-ahu-w31",
              scheduleName: "AHU Schedule",
              columns: [
                { columnNumber: 0, headerText: "Mark", fieldName: "Mark" },
                ...UNITS.map((u, idx) => ({
                  columnNumber: idx + 1,
                  headerText: u.name,
                  fieldName: u.name,
                })),
              ],
              rows: rows.map((row) => ({
                rowNumber: row.rowNumber,
                kind: "Data",
                values: [
                  row.mark,
                  ...UNITS.map((u) => targetOf(row.uniqueId, u.paramId).displayValue),
                ],
                subjectIds: [row.elementId],
                bindings: [
                  {
                    columnNumber: 0,
                    targetElementIds: [row.elementId],
                    parameterName: "Mark",
                    parameterId: 801,
                    storageType: "String",
                    rawValue: row.mark,
                    displayValue: row.mark,
                    isTypeParameter: false,
                    isEditable: false,
                    blocker: "ReadOnly",
                    targets: [],
                  },
                  ...UNITS.map((u, idx) => {
                    const cur = targetOf(row.uniqueId, u.paramId);
                    return {
                      columnNumber: idx + 1,
                      targetElementIds: [row.elementId],
                      parameterName: u.name,
                      parameterId: u.paramId,
                      storageType: "Double",
                      rawValue: cur.rawValue,
                      displayValue: cur.displayValue,
                      isTypeParameter: false,
                      isEditable: true,
                      blocker: "None",
                      targets: [cur],
                      displayUnit: cur.displayUnit,
                    };
                  }),
                ],
              })),
            },
          ],
        });
      if (key === "revit.resolve.unit-value") {
        const req = payload as { text?: string; items?: readonly { text: string }[] };
        return ok(
          Array.isArray(req.items)
            ? {
                ok: true,
                value: null,
                text: null,
                refusal: null,
                results: req.items.map((item) => parseOne(item.text)),
              }
            : parseOne(String(req.text ?? "")),
        );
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
          results: edits.map((edit, index) => {
            const current = targetOf(edit.uniqueId!, edit.parameterId!);
            if (!edit.clear && !String(edit.value ?? "").trim())
              return {
                index,
                ok: false,
                current,
                code: "invalid-value",
                error: `A value is required for Double parameter '${current.parameterName}'.`,
              };
            return { index, ok: true, current };
          }),
        });
      }
      return jsonReply({ requestId, key, verdict: "failed", code: "Unavailable" }, 409);
    },
  });
  onTestFinished(() => host.close());
  const db = new DatabaseSync(host.dbPath, { readOnly: true });
  onTestFinished(() => db.close());
  const persistedWork = () => {
    const row = db.prepare("SELECT doc_json FROM subject WHERE kind=?").get("parameter-values");
    return (row ? JSON.parse(String(row.doc_json)) : { targets: {} }) as {
      targets?: Record<string, { edit?: { value?: { value?: string } } }>;
    };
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
  await page.send("Page.navigate", {
    url: `${host.baseUrl}/schedules?target=${DOC_KEY}&schedule=778`,
  });
  const input = gestures(page);
  const shoot = async (name: string) => {
    if (!shotDir) return;
    const { data } = (await page.send("Page.captureScreenshot", { format: "png" })) as {
      data: string;
    };
    writeFileSync(join(shotDir, name), Buffer.from(data, "base64"));
  };
  const snap = () =>
    page.evaluate(() => {
      const notes = [...document.querySelectorAll<HTMLElement>(".pe-grid-refusal-note")].map(
        (el) => ({
          cell: el.closest<HTMLElement>("[data-grid-cell]")?.dataset.gridCell ?? null,
          text: el.textContent ?? "",
          pointerEvents: getComputedStyle(el).pointerEvents,
        }),
      );
      const refusedCells = [...document.querySelectorAll<HTMLElement>("[data-grid-refused]")].map(
        (el) => el.dataset.gridCell ?? "",
      );
      return {
        notes,
        refusedCells,
        activeCell:
          document.querySelector<HTMLElement>("[data-grid-active]")?.dataset.gridCell ?? null,
        editingCell:
          document
            .querySelector<HTMLElement>("[data-grid-cell] input")
            ?.closest<HTMLElement>("[data-grid-cell]")?.dataset.gridCell ?? null,
        c31Val:
          document.querySelector('[data-grid-cell="3:1"] .pe-grid-cell-value')?.textContent ?? "",
        c41Val:
          document.querySelector('[data-grid-cell="4:1"] .pe-grid-cell-value')?.textContent ?? "",
      };
    });

  await expect
    .poll(() =>
      page.evaluate(() => {
        const cell = document.querySelector<HTMLElement>('[data-grid-cell="0:1"]');
        return Boolean(cell) && cell?.getAttribute("aria-readonly") !== "true";
      }),
    )
    .toBe(true);

  await expect.poll(() => input.click('[data-grid-cell="0:1"]')).toMatchObject({ outcome: "done" });
  await page.evaluate(() => {
    const grid = document.querySelector('[role="grid"]')!;
    const dt = new DataTransfer();
    dt.setData("text/plain", "325\t\n415\t2.5\n\t2.6\nbad-flow\tbad-esp");
    grid.dispatchEvent(
      new ClipboardEvent("paste", { clipboardData: dt, bubbles: true, cancelable: true }),
    );
    return true;
  });

  await expect
    .poll(() => page.evaluate(() => document.querySelectorAll(".pe-grid-refusal-note").length))
    .toBeGreaterThan(0);
  await shoot("w31-01-two-refused-one-note.png");

  await expect.poll(snap).toMatchObject({
    refusedCells: ["3:1", "3:2"],
    notes: [
      {
        cell: "3:1",
        text: 'Revit could not read "bad-flow" as CFM.',
        pointerEvents: "none",
      },
    ],
  });

  const clickBelow = await input.click('[data-grid-cell="4:1"]');
  expect(clickBelow, JSON.stringify(clickBelow)).toMatchObject({ outcome: "done" });
  await expect.poll(snap).toMatchObject({
    activeCell: "4:1",
    editingCell: null,
    notes: [],
    refusedCells: ["3:1", "3:2"],
  });

  await expect.poll(() => input.press("Enter")).toMatchObject({ outcome: "done" });
  await expect
    .poll(() => input.type(".pe-grid-cell input", "615", { replace: true }))
    .toMatchObject({ outcome: "done" });
  await expect.poll(snap).toMatchObject({
    editingCell: "4:1",
    notes: [],
    refusedCells: ["3:1", "3:2"],
  });
  await shoot("w31-02-editing-below-uncovered.png");

  await expect.poll(() => input.press("Enter")).toMatchObject({ outcome: "done" });
  await expect.poll(snap).toMatchObject({
    c41Val: "615 CFM",
    notes: [],
    refusedCells: ["3:1", "3:2"],
  });

  await expect.poll(() => input.click('[data-grid-cell="3:1"]')).toMatchObject({ outcome: "done" });
  await expect.poll(snap).toMatchObject({
    activeCell: "3:1",
    refusedCells: ["3:1", "3:2"],
    notes: [{ cell: "3:1", text: 'Revit could not read "bad-flow" as CFM.' }],
  });

  await expect.poll(() => input.press("Escape")).toMatchObject({ outcome: "done" });
  await expect.poll(snap).toMatchObject({
    activeCell: "3:1",
    notes: [],
    refusedCells: ["3:1", "3:2"],
  });

  await expect.poll(() => input.click('[data-grid-cell="3:2"]')).toMatchObject({ outcome: "done" });
  await expect.poll(snap).toMatchObject({
    activeCell: "3:2",
    refusedCells: ["3:1", "3:2"],
    notes: [
      {
        cell: "3:2",
        text: 'Revit could not read "bad-esp" as in.wg: Pressure must be numeric',
      },
    ],
  });
  await shoot("w31-03-second-cell-own-reason.png");

  await expect.poll(() => input.click('[data-grid-cell="3:1"]')).toMatchObject({ outcome: "done" });
  await expect.poll(snap).toMatchObject({
    activeCell: "3:1",
    notes: [{ cell: "3:1", text: 'Revit could not read "bad-flow" as CFM.' }],
  });

  await expect.poll(() => input.press("Enter")).toMatchObject({ outcome: "done" });
  await expect
    .poll(() => input.type(".pe-grid-cell input", "oops", { replace: true }))
    .toMatchObject({ outcome: "done" });
  await expect.poll(() => input.press("Enter")).toMatchObject({ outcome: "done" });
  await expect.poll(snap).toMatchObject({
    refusedCells: ["3:1", "3:2"],
    notes: [{ cell: "3:1", text: 'Revit could not read "oops" as CFM.' }],
  });

  await expect
    .poll(() => input.type(".pe-grid-cell input", "525", { replace: true }))
    .toMatchObject({ outcome: "done" });
  await expect.poll(() => input.click('[data-grid-cell="4:1"]')).toMatchObject({ outcome: "done" });
  await expect.poll(snap).toMatchObject({
    activeCell: "4:1",
    c31Val: "525 CFM",
    notes: [],
    refusedCells: ["3:2"],
  });
  const w31FlowKey = canonicalTargetKey({
    ownerKind: "element",
    stableTargetId: "w31-ahu-4",
    parameterId: UNITS[0].paramId,
    scope: "instance",
  });
  await expect.poll(() => persistedWork().targets?.[w31FlowKey]?.edit?.value?.value).toBe("525");

  await expect.poll(() => input.click('[data-grid-cell="3:2"]')).toMatchObject({ outcome: "done" });
  await expect.poll(snap).toMatchObject({
    activeCell: "3:2",
    notes: [
      {
        cell: "3:2",
        text: 'Revit could not read "bad-esp" as in.wg: Pressure must be numeric',
      },
    ],
  });
  await expect.poll(() => input.press("Escape")).toMatchObject({ outcome: "done" });
  await expect.poll(snap).toMatchObject({ notes: [], refusedCells: ["3:2"] });
  await expect.poll(() => input.press("Enter")).toMatchObject({ outcome: "done" });
  await expect
    .poll(() => input.type(".pe-grid-cell input", "2.8", { replace: true }))
    .toMatchObject({ outcome: "done" });
  await expect.poll(() => input.press("Enter")).toMatchObject({ outcome: "done" });
  await expect.poll(snap).toMatchObject({ notes: [], refusedCells: [] });
}, 120_000);
