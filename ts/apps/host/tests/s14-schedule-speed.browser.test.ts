import { gestures, openBrowser } from "@pe/browser";
import { canonicalTargetKey } from "@pe/host-contracts/agent";
import type { RevitApplyParameterValues } from "@pe/host-contracts/generated";
import { randomUUID } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { expect, onTestFinished, test } from "vite-plus/test";
import { webClient } from "../../../scripts/web-paths.ts";
import { HOST_CONTRACT_VERSION } from "../src/build-stamp.ts";
import { resolveDesktopHostConfig } from "../src/desktop-config.ts";
import { bootHost, DOC_KEY, jsonReply, openMcpSession } from "./action-host.ts";
import { runWork } from "./run-helpers.ts";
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
    return Number.isFinite(num)
      ? { ok: true, value: num, text: String(num), refusal: null }
      : { ok: false, value: null, text: null, refusal: `Not a valid number: ${text}` };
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
          results: edits.map((edit, index) => ({
            index,
            ok: true,
            current: targetOf(edit.uniqueId!, edit.parameterId!),
          })),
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
