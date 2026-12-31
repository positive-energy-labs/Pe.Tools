import { runAction, runCells } from "./run-helpers.ts";
import homes from "../../../packages/host-core/tests/project-home-answers.json" with { type: "json" };
import { gestures, openBrowser } from "@pe/browser";
import { canonicalTargetKey, decisionKey, parameterValuesWork } from "@pe/host-contracts/agent";
import { HOST_CONTEXT_HEADER, HOST_RUNTIME_SERVICE_HEADER } from "@pe/host-contracts/contracts";
import { reveal } from "@pe/host-contracts/credential-read";
import type {
  RevitApplyParameterValues,
  RevitDetailParameterValues,
} from "@pe/host-contracts/generated";
import { sha256Hex } from "@pe/host-core";
import { cpSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { expect, onTestFinished, test } from "vite-plus/test";
import { mintContext, retireContext } from "../src/page-identity.ts";
import { bootHost, DOC_KEY, openMcpSession, rawHttp, SESSION_ID } from "./action-host.ts";
import { parameterTableExample, bundledPeaSkills } from "@pe/product-catalog/skills";
import { settle } from "./effect-test.ts";
import { fanWorld } from "./fans-put-back-world.ts";

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../../../..");
const POD_SOURCE = join(REPO_ROOT, "examples", "pods", "equipment-schedule");

const manual = join(REPO_ROOT, "ts/products/ducts/domain/src/fixtures/catalogs/price-lbp/lbp.pdf");

const FLOW_UNIT = {
  specTypeId: "autodesk.spec.aec.hvac:airFlow-1.0.0",
  typeId: "autodesk.unit.unit:usGallonsPerMinute-1.0.1",
  label: "GPM",
  symbol: "GPM",
} as const;

const HEAD_UNIT = {
  specTypeId: "autodesk.spec.aec:length-1.0.0",
  typeId: "autodesk.unit.unit:feet-1.0.1",
  label: "ft",
  symbol: "ft",
} as const;

const PUMP_TYPE_CHW = "pump-type-chw-100";
const PUMP_TYPE_HW = "pump-type-hw-40";
const PUMP_1 = "pump-inst-1";
const PUMP_2 = "pump-inst-2";
const PUMP_3 = "pump-inst-3";

const PARAM_DESIGN_FLOW = 501;
const PARAM_DESIGN_HEAD = 502;
const PARAM_MARK = 601;
const PARAM_COMMENTS = 602;
const PARAM_EFFICIENCY = 603;

const TARGET_CHW_FLOW = {
  ownerKind: "element-type",
  scope: "type",
  stableTargetId: PUMP_TYPE_CHW,
  parameterId: PARAM_DESIGN_FLOW,
} as const;

const TARGET_CHW_HEAD = {
  ownerKind: "element-type",
  scope: "type",
  stableTargetId: PUMP_TYPE_CHW,
  parameterId: PARAM_DESIGN_HEAD,
} as const;

const TARGET_P2_MARK = {
  ownerKind: "element",
  scope: "instance",
  stableTargetId: PUMP_2,
  parameterId: PARAM_MARK,
} as const;

const TARGET_P1_COMMENTS = {
  ownerKind: "element",
  scope: "instance",
  stableTargetId: PUMP_1,
  parameterId: PARAM_COMMENTS,
} as const;

type ParamReq = RevitApplyParameterValues.Req.Request;
type ParamTarget = RevitDetailParameterValues.Res.ParameterTarget;

interface PumpParamState {
  elementId: number;
  uniqueId: string;
  elementLabel: string;
  parameterId: number;
  parameterName: string;
  scope: "type" | "instance";
  storageType: "String" | "Double";
  value: string;
  unit?: typeof FLOW_UNIT | typeof HEAD_UNIT;
  isReadOnly?: boolean;
  readOnlyReason?: string;
}

function createPumpWorld(partial = false) {
  const params = new Map<string, PumpParamState>();
  const put = (entry: PumpParamState) => {
    params.set(`${entry.uniqueId}:${entry.parameterId}`, entry);
  };

  put({
    elementId: 2001,
    uniqueId: PUMP_TYPE_CHW,
    elementLabel: "Base-Mounted End-Suction 100 GPM",
    parameterId: PARAM_DESIGN_FLOW,
    parameterName: "Design Flow",
    scope: "type",
    storageType: "Double",
    value: "100",
    unit: FLOW_UNIT,
  });
  put({
    elementId: 2001,
    uniqueId: PUMP_TYPE_CHW,
    elementLabel: "Base-Mounted End-Suction 100 GPM",
    parameterId: PARAM_DESIGN_HEAD,
    parameterName: "Design Head",
    scope: "type",
    storageType: "Double",
    value: "45",
    unit: HEAD_UNIT,
  });
  put({
    elementId: 2002,
    uniqueId: PUMP_TYPE_HW,
    elementLabel: "Inline Circulator 40 GPM",
    parameterId: PARAM_DESIGN_FLOW,
    parameterName: "Design Flow",
    scope: "type",
    storageType: "Double",
    value: "40",
    unit: FLOW_UNIT,
  });
  put({
    elementId: 2002,
    uniqueId: PUMP_TYPE_HW,
    elementLabel: "Inline Circulator 40 GPM",
    parameterId: PARAM_DESIGN_HEAD,
    parameterName: "Design Head",
    scope: "type",
    storageType: "Double",
    value: "22",
    unit: HEAD_UNIT,
  });

  const instances = [
    {
      elementId: 3001,
      uniqueId: PUMP_1,
      typeUniqueId: PUMP_TYPE_CHW,
      typeName: "Base-Mounted End-Suction 100 GPM",
      mark: "P-1",
      comments: "Primary CHW",
      efficiency: "89%",
    },
    {
      elementId: 3002,
      uniqueId: PUMP_2,
      typeUniqueId: PUMP_TYPE_CHW,
      typeName: "Base-Mounted End-Suction 100 GPM",
      mark: "P-2",
      comments: "Standby CHW",
      efficiency: "89%",
    },
    {
      elementId: 3003,
      uniqueId: PUMP_3,
      typeUniqueId: PUMP_TYPE_HW,
      typeName: "Inline Circulator 40 GPM",
      mark: "P-3",
      comments: "Reheat loop",
      efficiency: "84%",
    },
  ];

  for (const inst of instances) {
    put({
      elementId: inst.elementId,
      uniqueId: inst.uniqueId,
      elementLabel: inst.mark,
      parameterId: PARAM_MARK,
      parameterName: "Mark",
      scope: "instance",
      storageType: "String",
      value: inst.mark,
    });
    put({
      elementId: inst.elementId,
      uniqueId: inst.uniqueId,
      elementLabel: inst.mark,
      parameterId: PARAM_COMMENTS,
      parameterName: "Comments",
      scope: "instance",
      storageType: "String",
      value: inst.comments,
    });
    put({
      elementId: inst.elementId,
      uniqueId: inst.uniqueId,
      elementLabel: inst.mark,
      parameterId: PARAM_EFFICIENCY,
      parameterName: "Motor Efficiency",
      scope: "instance",
      storageType: "String",
      value: inst.efficiency,
      isReadOnly: true,
      readOnlyReason: "Calculated from pump curve; read-only",
    });
  }

  let applyCalls = 0;
  let lockP3Comments = false;

  const getEntry = (uniqueId: string, parameterId: number) => {
    const entry = params.get(`${uniqueId}:${parameterId}`);
    if (!entry) throw new Error(`Unknown pump parameter ${uniqueId}:${parameterId}`);
    return entry;
  };

  const observe = (uniqueId: string, parameterId: number): ParamTarget => {
    const entry = getEntry(uniqueId, parameterId);
    const readOnly = Boolean(
      entry.isReadOnly || (lockP3Comments && uniqueId === PUMP_3 && parameterId === PARAM_COMMENTS),
    );
    const displayValue = entry.unit ? `${entry.value} ${entry.unit.symbol}` : entry.value;
    return {
      documentKey: DOC_KEY,
      elementId: entry.elementId,
      uniqueId: entry.uniqueId,
      elementLabel: entry.elementLabel,
      parameterId: entry.parameterId,
      parameterName: entry.parameterName,
      scope: entry.scope,
      storageType: entry.storageType,
      isReadOnly: readOnly,
      ...(readOnly ? { readOnlyReason: entry.readOnlyReason ?? "Locked by Revit workset" } : {}),
      hasValue: entry.value !== "",
      rawValue: entry.value,
      displayValue,
      ...(entry.unit ? { specTypeId: entry.unit.specTypeId, displayUnit: entry.unit } : {}),
    };
  };

  const placedByType = (typeUniqueId: string) =>
    instances.filter((i) => i.typeUniqueId === typeUniqueId).map((i) => i.uniqueId);

  const buildSchedule = () => {
    const columns = [
      {
        columnNumber: 1,
        headerText: "Mark",
        key: "mark",
        fieldName: "Mark",
        profileFieldIndex: 0,
        isCalculated: false,
        isCombinedParameter: false,
      },
      {
        columnNumber: 2,
        headerText: "Design Flow",
        key: "flow",
        fieldName: "Design Flow",
        profileFieldIndex: 1,
        isCalculated: false,
        isCombinedParameter: false,
      },
      {
        columnNumber: 3,
        headerText: "Design Head",
        key: "head",
        fieldName: "Design Head",
        profileFieldIndex: 2,
        isCalculated: false,
        isCombinedParameter: false,
      },
      {
        columnNumber: 4,
        headerText: "Comments",
        key: "comments",
        fieldName: "Comments",
        profileFieldIndex: 3,
        isCalculated: false,
        isCombinedParameter: false,
      },
      {
        columnNumber: 5,
        headerText: "Motor Efficiency",
        key: "efficiency",
        fieldName: "Motor Efficiency",
        profileFieldIndex: 4,
        isCalculated: false,
        isCombinedParameter: false,
      },
    ];
    const rows = instances.map((inst, index) => {
      const mark = observe(inst.uniqueId, PARAM_MARK);
      const flow = observe(inst.typeUniqueId, PARAM_DESIGN_FLOW);
      const head = observe(inst.typeUniqueId, PARAM_DESIGN_HEAD);
      const comments = observe(inst.uniqueId, PARAM_COMMENTS);
      const eff = observe(inst.uniqueId, PARAM_EFFICIENCY);
      return {
        rowNumber: index + 1,
        kind: "Data",
        values: [
          mark.displayValue ?? "",
          flow.displayValue ?? "",
          head.displayValue ?? "",
          comments.displayValue ?? "",
          eff.displayValue ?? "",
        ],
        bindingKind: "SingleSubject",
        resolutionStatus: "Bound",
        resolutionReason: "None",
        subjectIds: [inst.elementId],
        bindings: [
          {
            columnNumber: 1,
            targetElementIds: [inst.elementId],
            parameterName: "Mark",
            parameterId: PARAM_MARK,
            storageType: "String",
            rawValue: mark.rawValue,
            displayValue: mark.displayValue,
            isTypeParameter: inst.uniqueId === PUMP_2,
            isEditable: true,
            targets: inst.uniqueId === PUMP_3 ? [mark, observe(PUMP_2, PARAM_MARK)] : [mark],
            blocker: "None",
            hasMixedValues: false,
          },
          {
            columnNumber: 2,
            targetElementIds: [flow.elementId],
            parameterName: "Design Flow",
            parameterId: PARAM_DESIGN_FLOW,
            storageType: "Double",
            rawValue: flow.rawValue,
            displayValue: flow.displayValue,
            isTypeParameter: true,
            isEditable: true,
            targets: [flow],
            blocker: "None",
            hasMixedValues: false,
            displayUnit: FLOW_UNIT,
          },
          {
            columnNumber: 3,
            targetElementIds: [head.elementId],
            parameterName: "Design Head",
            parameterId: PARAM_DESIGN_HEAD,
            storageType: "Double",
            rawValue: head.rawValue,
            displayValue: head.displayValue,
            isTypeParameter: true,
            isEditable: true,
            targets: inst.uniqueId === PUMP_3 ? [{ ...head, scope: null }] : [head],
            blocker: "None",
            hasMixedValues: false,
            displayUnit: HEAD_UNIT,
          },
          {
            columnNumber: 4,
            targetElementIds: [inst.elementId],
            parameterName: "Comments",
            parameterId: PARAM_COMMENTS,
            storageType: "String",
            rawValue: comments.rawValue,
            displayValue: comments.displayValue,
            isTypeParameter: false,
            isEditable: true,
            targets: [comments],
            blocker: "None",
            hasMixedValues: false,
          },
          {
            columnNumber: 5,
            targetElementIds: [inst.elementId],
            parameterName: "Motor Efficiency",
            parameterId: PARAM_EFFICIENCY,
            storageType: "String",
            rawValue: eff.rawValue,
            displayValue: eff.displayValue,
            isTypeParameter: false,
            isEditable: false,
            targets: [eff],
            blocker: "ReadOnlyParameter",
            hasMixedValues: false,
          },
        ],
      };
    });
    return {
      documentTitle: "Hospital.rvt",
      queryKind: "ScheduleNames",
      requestedScheduleCount: 1,
      resolvedScheduleCount: 1,
      issues: [],
      entries: [
        {
          scheduleId: 4001,
          scheduleUniqueId: "sched-pumps",
          scheduleName: "Pump Schedule",
          categoryName: "Mechanical Equipment",
          isTemplate: false,
          isPlacedOnSheet: true,
          sheetPlacements: [],
          isEmpty: false,
          bindingStatus: "Complete",
          notApplicableRowCount: 0,
          nonBindableRowCount: 0,
          bindableRowCount: rows.length,
          boundRowCount: rows.length,
          unboundRowCount: 0,
          visibleBodyRowCount: rows.length,
          subjectCount: instances.length,
          subjects: instances.map((i) => ({
            subjectId: i.elementId,
            subjectUniqueId: i.uniqueId,
            kind: "FamilyInstance",
            categoryName: "Mechanical Equipment",
            displayName: i.mark,
            familyName: "Centrifugal Pump",
            familyTypeName: i.typeName,
          })),
          columns,
          rows,
        },
      ],
    };
  };

  const { exchange } = fanWorld(
    null,
    {},
    {
      "project.home.get": () => homes.bound,
      "revit.catalog.schedules": () => ({
        entries: [
          {
            scheduleId: 4001,
            scheduleUniqueId: "sched-pumps",
            name: "Pump Schedule",
            categoryName: "Mechanical Equipment",
            isTemplate: false,
            isItemized: true,
            filterBySheet: false,
            isPlacedOnSheet: true,
            sheetPlacements: [],
            filters: [],
            parameterUsages: [],
            customParameters: [],
            visibleBodyRowCount: instances.length,
            visibleFamilyCount: 1,
            visibleInstanceCount: instances.length,
            visibleFamilies: [],
            browserPaths: [],
          },
        ],
        issues: [],
      }),
      "revit.detail.schedules": () => buildSchedule(),
      "revit.resolve.unit-value": (req: {
        spec: string;
        unit: string;
        text: string;
        items?: readonly { text: string }[];
      }) => {
        const parse = (t: string) => {
          const cleaned = String(t ?? "")
            .trim()
            .replace(/\s*(gpm|ft)$/i, "")
            .trim();
          const num = Number(cleaned);
          return !cleaned || !Number.isFinite(num)
            ? { ok: false, refusal: `Invalid measured number: ${t}` }
            : { ok: true, value: num, text: String(num) };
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
      "revit.detail.parameter-values": ({ edits }: ParamReq) => {
        const results = edits.map((edit, index) => {
          const current = observe(edit.uniqueId!, edit.parameterId!);
          if (
            !current.isReadOnly &&
            !edit.clear &&
            !String(edit.value ?? "").trim() &&
            (current.storageType === "Double" || current.storageType === "Integer")
          )
            return {
              index,
              ok: false,
              current,
              code: "invalid-value",
              error: `A value is required for ${current.storageType} parameter '${current.parameterName}'.`,
            };
          return { index, ok: true, current };
        });
        const seenTypes = new Set<string>();
        const types = [];
        for (const r of results) {
          if (r.current.scope === "type" && !seenTypes.has(r.current.uniqueId)) {
            seenTypes.add(r.current.uniqueId);
            const placed = placedByType(r.current.uniqueId);
            types.push({
              uniqueId: r.current.uniqueId,
              name: r.current.elementLabel ?? r.current.uniqueId,
              placedUniqueIds: placed,
              affectedCount: placed.length,
            });
          }
        }
        return {
          dryRun: true,
          applied: 0,
          documentKey: DOC_KEY,
          results,
          types,
        };
      },
      "revit.apply.parameter-values": ({ edits }: ParamReq) => {
        applyCalls++;
        return {
          dryRun: false,
          applied: partial ? edits.length - 1 : edits.length,
          documentKey: DOC_KEY,
          results: edits.map(({ uniqueId, parameterId, value, expected }, index) => {
            const current = observe(uniqueId!, parameterId!);
            expect(expected?.rawValue).toBe(current.rawValue);
            if (partial && parameterId === PARAM_MARK)
              return { index, ok: false, current, error: "Locked" };
            const entry = getEntry(uniqueId!, parameterId!);
            const rawNext = String(value ?? "").trim();
            entry.value = entry.unit
              ? rawNext.replace(new RegExp(`\\s*${entry.unit.symbol}$`, "i"), "").trim()
              : rawNext;
            return {
              index,
              ok: true,
              current,
              kept:
                partial && parameterId === PARAM_DESIGN_FLOW
                  ? null
                  : observe(uniqueId!, parameterId!),
              canPutBack: true,
            };
          }),
        };
      },
    },
  );

  return {
    exchange,
    getValue: (uniqueId: string, parameterId: number) => getEntry(uniqueId, parameterId).value,
    getApplyCalls: () => applyCalls,
    setLockP3Comments: (locked: boolean) => {
      lockP3Comments = locked;
    },
  };
}

function setupEquipmentPodHomes({
  userHome,
  isolatedRoot,
}: {
  userHome: string;
  isolatedRoot: string;
}) {
  mkdirSync(join(isolatedRoot, "shared-drive", homes.bound.path), { recursive: true });
  const dest = join(userHome, "Pods", "equipment-schedule");
  mkdirSync(dirname(dest), { recursive: true });
  cpSync(POD_SOURCE, dest, { recursive: true });
}

async function clickReady(
  page: Awaited<ReturnType<Awaited<ReturnType<typeof openBrowser>>["page"]>>,
  input: ReturnType<typeof gestures>,
  selector: string,
) {
  await expect
    .poll(() =>
      page.evaluate((sel) => {
        const el = document.querySelector(sel);
        if (!el?.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true }))
          return "missing";
        if (el.getAttribute("aria-disabled") === "true") return "disabled";
        if (el.getAttribute("aria-busy") === "true") return "busy";
        return "ready";
      }, selector),
    )
    .toBe("ready");
  const res = await input.click(selector);
  expect(res, `${selector}: ${JSON.stringify(res)}`).toMatchObject({ outcome: "done" });
}

test("equipment-schedule Pod edits type & instance parameters, refuses locked/stale cells, undoes, and puts back in Chromium", async () => {
  const world = createPumpWorld();
  const host = await bootHost({
    exchange: world.exchange,
    asksProjectHome: true,
    setupHomes: setupEquipmentPodHomes,
  });
  onTestFinished(() => host.close());

  const db = new DatabaseSync(host.dbPath, { readOnly: true });
  onTestFinished(() => db.close());
  const stored = () => {
    const row = db.prepare("SELECT doc_json FROM subject WHERE kind=?").get("parameter-values");
    return row ? JSON.parse(String(row.doc_json)) : { targets: {} };
  };

  const browser = await openBrowser({ mode: "headless" });
  onTestFinished(() => browser.close());
  const page = await browser.page();
  const edits: unknown[] = [];
  await page.send("Network.enable");
  page.subscribe(({ method, params }) => {
    if (method !== "Network.requestWillBeSent") return;
    const { request } = params as { request: { url: string; postData?: string } };
    if (request.url.includes("/pe/cells/edit") && request.postData)
      edits.push(...JSON.parse(request.postData).edits);
  });
  const podUrl = `${host.baseUrl}/pages/equipment-schedule--table/?target=${DOC_KEY}&session=${SESSION_ID}&surface=revit-strip`;
  const input = gestures(page);
  await page.send("Page.navigate", { url: podUrl });

  const click = (selector: string) => clickReady(page, input, selector);

  const editCell = async (selector: string, text: string) => {
    expect(await input.click(selector)).toMatchObject({ outcome: "done" });
    await input.press("Enter");
    await page.send("Input.insertText", { text });
    await input.press("Enter");
  };

  await expect
    .poll(() =>
      page.evaluate(
        () =>
          document.querySelector('[data-grid-cell="0:1"]')?.textContent ??
          document.body?.innerText ??
          "",
      ),
    )
    .toContain("100 GPM");

  expect(
    await page.evaluate(() =>
      ["2:0", "2:2"].map(
        (coord) =>
          document.querySelector(`[data-grid-cell="${coord}"]`)?.getAttribute("aria-description") ??
          "",
      ),
    ),
  ).toEqual(["No single owner", "No parameter owner or scope"]);
  const flowKey = canonicalTargetKey(TARGET_CHW_FLOW);
  const p2MarkKey = canonicalTargetKey(TARGET_P2_MARK);
  const p1CommentsKey = canonicalTargetKey(TARGET_P1_COMMENTS);

  await editCell('[data-grid-cell="0:1"]', "125");

  await expect
    .poll(() => stored().targets?.[flowKey]?.edit?.value)
    .toEqual({
      value: "125",
      unit: FLOW_UNIT.typeId,
    });
  await expect
    .poll(() =>
      page.evaluate(() => {
        const read = (coord: string) => {
          const el = document.querySelector(`[data-grid-cell="${coord}"]`);
          return {
            old: el?.querySelector(".pe-grid-cell-old")?.textContent?.trim() ?? null,
            arrow: el?.querySelector(".pe-grid-cell-arrow")?.textContent?.trim() ?? null,
            value: el?.querySelector(".pe-grid-cell-value")?.textContent?.trim() ?? null,
          };
        };
        return { p1: read("0:1"), p2: read("1:1"), p3: read("2:1") };
      }),
    )
    .toEqual({
      p1: { old: "100 GPM", arrow: "→", value: "125 GPM" },
      p2: { old: "100 GPM", arrow: "→", value: "125 GPM" },
      p3: { old: null, arrow: null, value: "40 GPM" },
    });

  await click('[data-action="preview"]');
  await expect
    .poll(() =>
      page.evaluate(
        () => document.querySelector(':popover-open[aria-label="Preview"]')?.textContent ?? "",
      ),
    )
    .toContain("1 write affecting 2 placed elements");
  expect(await page.evaluate(() => document.body.innerText)).toContain(
    "Design Flow: 100 GPM → 125 GPM",
  );
  expect(edits[0]).toMatchObject({
    text: "125",
    observed: { displayUnit: FLOW_UNIT, displayValue: "100 GPM" },
  });
  expect(world.getValue(PUMP_TYPE_CHW, PARAM_DESIGN_FLOW)).toBe("100");

  const beforeApplyCalls = world.getApplyCalls();
  await click(':popover-open [aria-label="apply"]');
  await expect.poll(() => world.getValue(PUMP_TYPE_CHW, PARAM_DESIGN_FLOW)).toBe("125");
  expect(world.getApplyCalls()).toBe(beforeApplyCalls + 1);
  await expect.poll(() => stored().targets?.[flowKey]?.edit).toBeUndefined();

  const secondPage = await browser.page();
  await secondPage.send("Page.navigate", { url: podUrl });
  await expect
    .poll(() =>
      secondPage.evaluate(() => ({
        p1: document.querySelector('[data-grid-cell="0:1"]')?.textContent ?? "",
        p2: document.querySelector('[data-grid-cell="1:1"]')?.textContent ?? "",
        receipts: document.querySelector('[data-panel="receipts"]')?.textContent ?? "",
      })),
    )
    .toEqual({
      p1: "125 GPM",
      p2: "125 GPM",
      receipts: expect.stringContaining("Design Flow"),
    });
  await secondPage.send("Page.close");
  await page.send("Page.bringToFront");

  await editCell('[data-grid-cell="1:0"]', "P-2A");
  await expect.poll(() => stored().targets?.[p2MarkKey]?.edit?.value).toBe("P-2A");

  await click('[data-action="preview"]');
  await expect
    .poll(() =>
      page.evaluate(
        () => document.querySelector(':popover-open[aria-label="Preview"]')?.textContent ?? "",
      ),
    )
    .toContain("P-2A");
  await click(':popover-open [aria-label="apply"]');
  await expect.poll(() => world.getValue(PUMP_2, PARAM_MARK)).toBe("P-2A");
  await expect.poll(() => stored().targets?.[p2MarkKey]?.edit).toBeUndefined();
  await expect
    .poll(() => page.evaluate(() => document.querySelector("[data-outcome]")?.textContent ?? ""))
    .toContain("1 committed");
  await expect
    .poll(() =>
      page.evaluate(() => {
        const reread = document.querySelector('[data-grid-cell="1:0"]');
        return {
          text: reread?.textContent ?? "",
          staged: Boolean(reread?.hasAttribute("data-staged")),
        };
      }),
    )
    .toEqual({ text: expect.stringContaining("P-2A"), staged: false });
  expect(world.getValue(PUMP_1, PARAM_MARK)).toBe("P-1");
  expect(world.getValue(PUMP_3, PARAM_MARK)).toBe("P-3");

  expect(await input.click('[data-grid-cell="0:3"]')).toMatchObject({ outcome: "done" });
  await page.evaluate(() => {
    const grid = document.querySelector('[role="grid"]')!;
    const dt = new DataTransfer();
    dt.setData("text/plain", "Partial staged note\t99%");
    grid.dispatchEvent(
      new ClipboardEvent("paste", { bubbles: true, cancelable: true, clipboardData: dt }),
    );
    return true;
  });
  await expect
    .poll(() =>
      page.evaluate(() => ({
        notice: document.querySelector("[data-grid-notice]")?.textContent ?? "",
        stagedText: document.querySelector('[data-grid-cell="0:3"]')?.textContent ?? "",
        lockedText: document.querySelector('[data-grid-cell="0:4"]')?.textContent ?? "",
      })),
    )
    .toEqual({
      notice: "Skipped 1 locked cell (Calculated from pump curve; read-only)",
      stagedText: expect.stringContaining("Partial staged note"),
      lockedText: expect.not.stringContaining("99%"),
    });
  expect(stored().targets?.[p1CommentsKey]?.edit?.value).toBe("Partial staged note");
  await input.press("Control+z");
  await expect.poll(() => stored().targets?.[p1CommentsKey]?.edit).toBeUndefined();
  const undoRev = String(
    (
      db.prepare("SELECT revision FROM subject WHERE kind=?").get("parameter-values") as {
        revision: number;
      }
    ).revision,
  );
  await expect
    .poll(() =>
      page.evaluate(() => ({
        staged: Boolean(
          document.querySelector('[data-grid-cell="0:3"]')?.hasAttribute("data-staged"),
        ),
        rev: document.querySelector("[data-work-rev]")?.getAttribute("data-work-rev") ?? "",
      })),
    )
    .toEqual({ staged: false, rev: undoRev });

  const revBeforeRefusal = await page.evaluate(
    () => document.querySelector("[data-work-rev]")?.getAttribute("data-work-rev") ?? "",
  );
  expect(await input.click('[data-grid-cell="0:4"]')).toMatchObject({ outcome: "done" });
  await page.evaluate(() => {
    const grid = document.querySelector('[role="grid"]')!;
    const dt = new DataTransfer();
    dt.setData("text/plain", "99%");
    grid.dispatchEvent(
      new ClipboardEvent("paste", { bubbles: true, cancelable: true, clipboardData: dt }),
    );
    return true;
  });
  await expect
    .poll(() =>
      page.evaluate(() => ({
        refusedAttr: Boolean(
          document.querySelector('[data-grid-cell="0:4"]')?.hasAttribute("data-grid-refused"),
        ),
        alertText: document.querySelector(".pe-grid-refusal-note")?.textContent ?? "",
        outcome: document.querySelector("[data-outcome]")?.textContent ?? "",
        rev: document.querySelector("[data-work-rev]")?.getAttribute("data-work-rev") ?? "",
      })),
    )
    .toEqual({
      refusedAttr: true,
      alertText: expect.stringContaining("Calculated from pump curve; read-only"),
      outcome: expect.stringContaining("Calculated from pump curve; read-only"),
      rev: revBeforeRefusal,
    });
  expect(stored().targets?.[p1CommentsKey]?.edit).toBeUndefined();

  world.setLockP3Comments(true);
  await editCell('[data-grid-cell="2:3"]', "Blocked by Revit");
  await expect
    .poll(() =>
      page.evaluate(() => ({
        refusedAttr: Boolean(
          document.querySelector('[data-grid-cell="2:3"]')?.hasAttribute("data-grid-refused"),
        ),
        outcome: document.querySelector("[data-outcome]")?.textContent ?? "",
      })),
    )
    .toEqual({
      refusedAttr: true,
      outcome: expect.stringContaining("Locked by Revit workset"),
    });
  await input.press("Escape");
  world.setLockP3Comments(false);

  const staleRefusal = await page.send("Runtime.evaluate", {
    expression: `(async () => {
      const peer = await pe.parameters();
      const stale = { key: peer.key, revision: 0 };
      const res = await peer.stage([{ target: ${JSON.stringify(TARGET_P2_MARK)}, text: "Stale write" }], "Stale", stale);
      peer.dispose();
      return res;
    })()`,
    awaitPromise: true,
    returnByValue: true,
  });
  expect(staleRefusal.result.value).toMatchObject({
    ok: false,
    code: "stale_revision",
    refused: [{ target: { canonical: TARGET_P2_MARK } }],
  });

  await editCell('[data-grid-cell="0:3"]', "Temporary note");
  await expect.poll(() => stored().targets?.[p1CommentsKey]?.edit?.value).toBe("Temporary note");

  await expect
    .poll(() =>
      page.evaluate(
        () => document.querySelector('[data-grid-cell="0:3"]')?.getAttribute("data-staged") ?? null,
      ),
    )
    .toBe("human");
  await click('[data-grid-cell="0:3"]');
  await input.press("Delete");
  await expect.poll(() => stored().targets[p1CommentsKey]?.edit).toBeNull();
  expect(edits.at(-1)).toEqual({
    target: { at: "parameter", canonical: TARGET_P1_COMMENTS },
    drop: true,
  });
  await click('[data-action="undo"]');
  await expect.poll(() => stored().targets[p1CommentsKey]?.edit?.value).toBe("Temporary note");
  await click('[data-action="undo"]');
  await expect.poll(() => stored().targets?.[p1CommentsKey]?.edit).toBeUndefined();
  await expect
    .poll(() =>
      page.evaluate(() => document.querySelector('[data-grid-cell="0:3"]')?.textContent ?? ""),
    )
    .toBe("Primary CHW");

  await expect
    .poll(() =>
      page.evaluate(
        () => document.querySelectorAll('[data-panel="receipts"] [data-receipt]').length,
      ),
    )
    .toBeGreaterThanOrEqual(2);
  await clickReady(page, input, '[data-action="put-back-all"]');
  await clickReady(page, input, '[data-action="confirm-put-back"]');
  await expect.poll(() => world.getValue(PUMP_TYPE_CHW, PARAM_DESIGN_FLOW)).toBe("100");
  await expect.poll(() => world.getValue(PUMP_2, PARAM_MARK)).toBe("P-2");
  await expect
    .poll(() =>
      page.evaluate(
        () => document.querySelectorAll('[data-panel="receipts"] [data-receipt]').length,
      ),
    )
    .toBe(0);
});

test("replaceable-view proof: removing both /schedules and /sheet still lets equipment-schedule Pod reopen draft, evidence, and receipt", async () => {
  const world = createPumpWorld();
  const hostA = await bootHost({
    exchange: world.exchange,
    asksProjectHome: true,
    mcpSessions: new Map([
      [
        "pea-bearer",
        {
          thread: "replaceable-view-proof",
          turn: crypto.randomUUID(),
          stopRequested: false,
          ancestors: [],
          initiatingRole: "owner",
        },
      ],
    ]),
    setupHomes: setupEquipmentPodHomes,
  });

  const isolatedRoot = hostA.isolatedRoot;
  const humanCtx = mintContext({ kind: "human", via: "local" });
  const humanHeaders = {
    "content-type": "application/json",
    [HOST_RUNTIME_SERVICE_HEADER]: hostA.serviceName,
    [HOST_CONTEXT_HEADER]: reveal(humanCtx),
  };

  try {
    const workKey = parameterValuesWork(DOC_KEY);
    const stageForWrite = await rawHttp(`${hostA.baseUrl}/pe/cells/edit`, {
      method: "POST",
      headers: humanHeaders,
      body: JSON.stringify({
        seen: [{ key: workKey, revision: 0 }],
        edits: [
          {
            target: { at: "parameter", canonical: TARGET_P1_COMMENTS },
            text: "Commissioned by Sheet",
          },
        ],
        meta: { surface: { kind: "route", id: "sheet" }, gestureId: crypto.randomUUID() },
        label: "Sheet comments write",
      }),
    });
    expect(stageForWrite.status, stageForWrite.text).toBe(200);
    const revAfterComment = JSON.parse(stageForWrite.text).drafts[0].revision as number;

    const target = {
      kind: "document",
      key: DOC_KEY,
      fence: hostA.currentFence(),
      session: SESSION_ID,
    };
    const act = async (key: string, input: object) => {
      const id = crypto.randomUUID();
      const res = await rawHttp(`${hostA.baseUrl}/actions`, {
        method: "POST",
        headers: humanHeaders,
        body: JSON.stringify({ id, key, target, input }),
      });
      expect(res.status, res.text).toBe(202);
      const deadline = Date.now() + 10000;
      while (Date.now() < deadline) {
        const check = await rawHttp(`${hostA.baseUrl}/actions?id=${encodeURIComponent(id)}`, {
          headers: {
            ...humanHeaders,
            "x-pe-document-key": encodeURIComponent(DOC_KEY),
          },
        });
        const rows = JSON.parse(check.text);
        if (rows[0] && rows[0].state !== "running") return rows[0];
        await new Promise((r) => setTimeout(r, 50));
      }
      throw new Error(`Timed out waiting for ${key}`);
    };

    const planRow = await act("sheet.plan", {
      targets: [canonicalTargetKey(TARGET_P1_COMMENTS)],
      work: { key: workKey, revision: revAfterComment },
    });
    expect(planRow.state, JSON.stringify(planRow)).toBe("succeeded");

    const applyRow = await act("sheet.apply", {
      previewRef: planRow.id,
      targets: [canonicalTargetKey(TARGET_P1_COMMENTS)],
      work: { key: workKey, revision: revAfterComment },
    });
    expect(applyRow.state, JSON.stringify(applyRow)).toBe("succeeded");
    expect(world.getValue(PUMP_1, PARAM_COMMENTS)).toBe("Commissioned by Sheet");

    const workNow = JSON.parse(
      (
        await rawHttp(
          `${hostA.baseUrl}/pe/route-state/parameter-values?target=${encodeURIComponent(DOC_KEY)}`,
          { headers: humanHeaders },
        )
      ).text,
    );
    const stagePendingDraft = await rawHttp(`${hostA.baseUrl}/pe/cells/edit`, {
      method: "POST",
      headers: humanHeaders,
      body: JSON.stringify({
        seen: [{ key: workKey, revision: workNow.revision }],
        edits: [
          {
            target: { at: "parameter", canonical: TARGET_CHW_HEAD },
            text: "52",
          },
        ],
        meta: { surface: { kind: "route", id: "sheet" }, gestureId: crypto.randomUUID() },
        label: "Sheet staged head update",
      }),
    });
    expect(stagePendingDraft.status, stagePendingDraft.text).toBe(200);
    expect(JSON.parse(stagePendingDraft.text), stagePendingDraft.text).toMatchObject({ ok: true });

    const pea = await openMcpSession(hostA.baseUrl, {
      authorization: "Bearer pea-bearer",
      "content-type": "application/json",
    });
    const decision = {
      kind: "value",
      key: decisionKey({
        product: "equipment-schedule",
        cell: "DesignHead",
        subject: `UniqueId:${PUMP_TYPE_CHW}`,
      }),
      label: "Design Head",
      value: "52 ft",
      why: "Hydraulic calculation updated for coil pressure drop",
      citations: [
        {
          text: "Pump Curve Sheet M-601: 125 GPM @ 52 ft head",
          label: "Sheet M-601",
        },
        { path: manual, page: 2, supports: "Pump sizing" },
      ],
    };
    const recorded = await runAction(pea, "decisions.record", { decision, saw: [] });
    expect(recorded.parsed, recorded.text).toMatchObject({ status: "succeeded" });
    const [proposal] = (await act("decisions.read", { key: decision.key })).result.decisions;
    expect(proposal.waiting.decision.value).toBe("52 ft");
    expect(await act("decisions.record", { decision, saw: proposal.replaces })).toMatchObject({
      state: "succeeded",
    });
  } finally {
    retireContext(humanCtx);
    await hostA.close();
  }

  const removedRoutes: string[] = [];
  const hostB = await bootHost({
    isolatedRoot,
    exchange: world.exchange,
    asksProjectHome: true,
    onRequest: (req, res) => {
      const path = new URL(req.url ?? "/", "http://127.0.0.1").pathname;
      if (/^\/(?:pe\/route-state\/)?(?:sheet|schedules)(?:\/|$)/.test(path)) {
        removedRoutes.push(path);
        res.statusCode = 404;
        res.end("Removed built-in Sheet view");
        return true;
      }
      return false;
    },
  });
  onTestFinished(() => hostB.close());

  const unavailable = ["schedules", "sheet"].flatMap((route) => [
    `/${route}`,
    `/${route}/nested`,
    `/pe/route-state/${route}`,
  ]);
  for (const path of unavailable)
    expect((await rawHttp(`${hostB.baseUrl}${path}?target=${DOC_KEY}`)).status).toBe(404);
  expect(removedRoutes).toEqual(unavailable);

  const browser = await openBrowser({ mode: "headless" });
  onTestFinished(() => browser.close());
  const page = await browser.page();
  await page.send("Page.navigate", {
    url: `${hostB.baseUrl}/pages/equipment-schedule--table/?target=${DOC_KEY}&session=${SESSION_ID}&surface=revit-strip`,
  });

  await expect
    .poll(() =>
      page.evaluate(() => {
        const read = (coord: string) => {
          const el = document.querySelector(`[data-grid-cell="${coord}"]`);
          return {
            old: el?.querySelector(".pe-grid-cell-old")?.textContent?.trim() ?? null,
            arrow: el?.querySelector(".pe-grid-cell-arrow")?.textContent?.trim() ?? null,
            value: el?.querySelector(".pe-grid-cell-value")?.textContent?.trim() ?? null,
          };
        };
        return {
          p1Head: read("0:2"),
          p2Head: read("1:2"),
          p1Staged:
            document.querySelector('[data-grid-cell="0:2"]')?.getAttribute("data-staged") ?? "",
          receipts: document.querySelector('[data-panel="receipts"]')?.textContent ?? "",
          evidence: document.querySelector('[data-panel="evidence"]')?.textContent ?? "",
          citation: document.querySelector("[data-citation-text]")?.textContent ?? "",
        };
      }),
    )
    .toEqual({
      p1Head: { old: "45 ft", arrow: "→", value: "52 ft" },
      p2Head: { old: "45 ft", arrow: "→", value: "52 ft" },
      p1Staged: "human",
      receipts: expect.stringContaining("Commissioned by Sheet"),
      evidence: expect.stringContaining("Hydraulic calculation updated"),
      citation: "Pump Curve Sheet M-601: 125 GPM @ 52 ft head",
    });

  const pdf = await page.evaluate(async () => {
    const link = document.querySelector<HTMLAnchorElement>('a[href$="#page=2"]')!;
    const response = await fetch(link.href);
    const hash = await crypto.subtle.digest("SHA-256", await response.arrayBuffer());
    return {
      type: response.headers.get("content-type"),
      sha: Array.from(new Uint8Array(hash), (n) => n.toString(16).padStart(2, "0")).join(""),
    };
  });
  expect(pdf).toEqual({
    type: expect.stringContaining("application/pdf"),
    sha: sha256Hex(readFileSync(manual)),
  });
  const input = gestures(page);
  await clickReady(page, input, '[data-action="put-back"]');
  await clickReady(page, input, '[data-action="confirm-put-back"]');
  await expect.poll(() => world.getValue(PUMP_1, PARAM_COMMENTS)).toBe("Primary CHW");
  expect(removedRoutes).toEqual(unavailable);
  await expect
    .poll(() =>
      page.evaluate(() => {
        const el = document.querySelector('[data-grid-cell="0:2"]');
        return {
          old: el?.querySelector(".pe-grid-cell-old")?.textContent?.trim() ?? null,
          arrow: el?.querySelector(".pe-grid-cell-arrow")?.textContent?.trim() ?? null,
          value: el?.querySelector(".pe-grid-cell-value")?.textContent?.trim() ?? null,
        };
      }),
    )
    .toEqual({ old: "45 ft", arrow: "→", value: "52 ft" });
});

test("pe.parameters returns each committed, refused and unread target", async () => {
  const world = createPumpWorld(true);
  const host = await bootHost({
    exchange: world.exchange,
    asksProjectHome: true,
    setupHomes: setupEquipmentPodHomes,
  });
  onTestFinished(() => host.close());
  const browser = await openBrowser({ mode: "headless" });
  onTestFinished(() => browser.close());
  const page = await browser.page();
  await page.send("Page.navigate", {
    url: `${host.baseUrl}/pages/equipment-schedule--table/?target=${DOC_KEY}&session=${SESSION_ID}&surface=revit-strip`,
  });
  await expect
    .poll(() => page.evaluate(() => Boolean(document.querySelector('[data-grid-cell="0:1"]'))))
    .toBe(true);
  const edits = [
    { target: TARGET_P1_COMMENTS, text: "Note" },
    { target: TARGET_P2_MARK, text: "P-2B" },
    { target: TARGET_CHW_FLOW, text: "125" },
  ];
  const result = await page.send("Runtime.evaluate", {
    expression: `(async()=>{
      const work=await pe.parameters();
      try{
        const staged=await work.stage(${JSON.stringify(edits)},"Write three targets");
        if(!staged.ok)return staged;
        const plan=await work.plan({targets:${JSON.stringify(edits.map((e) => canonicalTargetKey(e.target)))}});
        return (await work.apply(plan)).targets;
      }finally{work.dispose()}
    })()`,
    awaitPromise: true,
    returnByValue: true,
  });
  expect(result.result.value, result.result.description).toEqual(
    expect.arrayContaining(
      edits.map(({ target }, index) => ({
        path: ["targets", canonicalTargetKey(target), "edit"],
        state: ["committed", "refused", "unknown"][index],
      })),
    ),
  );
  expect(world.getValue(PUMP_1, PARAM_COMMENTS)).toBe("Note");
  expect(world.getValue(PUMP_2, PARAM_MARK)).toBe("P-2");
  expect(world.getApplyCalls()).toBe(1);
});

test("build-pod recipe binds a vertical inspection table and reports each target after confirming exactly its preview", async () => {
  const world = createPumpWorld(true);
  const owners = [TARGET_P1_COMMENTS, TARGET_P2_MARK, TARGET_CHW_FLOW];
  expect(bundledPeaSkills.find((s) => s.name === "build-pod")?.content).toContain(
    parameterTableExample,
  );
  const host = await bootHost({
    exchange: world.exchange,
    asksProjectHome: true,
    mcpSessions: new Map([
      [
        "pea-bearer",
        {
          thread: "inspection",
          turn: crypto.randomUUID(),
          stopRequested: false,
          ancestors: [],
          initiatingRole: "owner",
        },
      ],
    ]),
    setupHomes: ({ userHome, isolatedRoot }) => {
      mkdirSync(join(isolatedRoot, "shared-drive", homes.bound.path), { recursive: true });
      const pod = join(userHome, "Pods", "inspection");
      const folder = join(pod, "pages", "checks");
      mkdirSync(folder, { recursive: true });
      writeFileSync(
        join(pod, "pod.json"),
        JSON.stringify({
          schemaVersion: 2,
          id: "inspection",
          name: "Inspection",
          version: "1.0.0",
          entrypoints: [],
        }),
      );
      writeFileSync(
        join(folder, "index.html"),
        `<!doctype html><title>Inspection</title>
        <script src="/pages/pe.js"></script><div id="table"></div>
        <script type="module">
          const columns = [{key:"name",label:"Check",width:170},{key:"value",label:"Reading",width:160}];
          const getRowId = row => row.uniqueId + ":" + row.parameterId;
          const bind = (row, column) => column.key === "name"
            ? {value:row.parameterName,editable:false}
            : {value:row.displayValue,observed:row};
          const readRows = async () => {
            const result = await pe.read("revit.detail.parameter-values", {
              edits: ${JSON.stringify(owners.map((t) => ({ uniqueId: t.stableTargetId, parameterId: t.parameterId, elementId: 0, value: "" })))}
            });
            return result.results.map(row => row.current);
          };
          ${parameterTableExample}
        </script>`,
      );
    },
  });
  onTestFinished(() => host.close());
  const browser = await openBrowser({ mode: "headless" });
  onTestFinished(() => browser.close());
  const page = await browser.page();
  const input = gestures(page);
  const click = (selector: string) => clickReady(page, input, selector);
  const body = () => page.evaluate(() => document.body.innerText);
  await page.send("Page.navigate", {
    url: `${host.baseUrl}/pages/inspection--checks/?target=${DOC_KEY}&session=${SESSION_ID}&surface=revit-strip`,
  });
  await expect.poll(body).toContain("100 GPM");
  const db = new DatabaseSync(host.dbPath, { readOnly: true });
  onTestFinished(() => db.close());
  const stored = () =>
    JSON.parse(
      String(
        db.prepare("SELECT doc_json FROM subject WHERE kind=?").get("parameter-values")?.doc_json ??
          '{"targets":{}}',
      ),
    ).targets;
  const keys = owners.map(canonicalTargetKey);
  for (const [i, text] of ["Inspection note", "P-2B", "125"].entries()) {
    await click(`[data-grid-cell="${i}:1"]`);
    await input.press("Enter");
    await page.send("Input.insertText", { text });
    await input.press("Enter");
    await expect.poll(() => stored()[keys[i]!]?.edit).toBeTruthy();
  }
  const pea = await openMcpSession(host.baseUrl, {
    authorization: "Bearer pea-bearer",
    "content-type": "application/json",
  });
  const hidden = await runCells(pea, "parameter-values", 3, {
    asked: true,
    edits: [{ target: { at: "parameter", canonical: TARGET_CHW_HEAD }, text: "51" }],
  });
  expect(hidden.parsed, hidden.text).toMatchObject({ status: "succeeded" });
  const proposal = await runCells(pea, "parameter-values", 4, {
    edits: [...owners.slice(0, 2), TARGET_CHW_HEAD].map((canonical, i) => ({
      target: { at: "parameter", canonical },
      text: ["Alternative", "P-2C", "52"][i],
    })),
  });
  expect(proposal.parsed, proposal.text).toMatchObject({ status: "succeeded" });
  await expect.poll(body).toContain("Pea proposes 2 values");
  expect(await body()).toContain("Inspection note");
  expect(await body()).toContain("Alternative");
  expect(await body()).not.toContain("52 ft");
  expect(
    await page.evaluate(
      () =>
        document.querySelector('[data-action="preview"]')?.getAttribute("aria-disabled") ?? null,
    ),
  ).toBeNull();
  await click('[aria-label="Reject all 2 values"]');
  await expect.poll(() => stored()[keys[0]!]?.suggestion).toBeUndefined();
  await click('[data-action="preview"]');
  await expect.poll(body).toContain("Design Flow: 100 GPM → 125 GPM");
  expect(await body()).toContain("affects 2 placed");
  expect(await body()).toContain("1 unrelated excluded");
  const journal = () => settle(host.journal.read({ document: DOC_KEY }));
  const plan = (await journal()).find((row) => row.key === "sheet.plan")!;
  expect(plan.id).toBeTruthy();
  expect(plan.suggestionsWaiting).toBe(1);
  expect(world.getApplyCalls()).toBe(0);
  await click(':popover-open [aria-label="apply"]');
  await expect.poll(body).toContain("1 committed");
  expect(await body()).toContain("1 refused");
  expect(await body()).toContain("1 unknown");
  expect(await body()).toContain("1 suggestion left waiting");
  const applied = (await journal()).find((row) => row.key === "sheet.apply")!;
  expect(applied.previewRef).toBe(plan.id);
  expect(applied.suggestionsWaiting).toBe(1);
  const detail = await page.evaluate(
    () => document.querySelector("[data-outcome] details")?.textContent ?? null,
  );
  for (const [i, key] of keys.entries()) {
    expect(detail).toContain(`${key} · ${["committed", "refused", "unknown"][i]}`);
  }
  expect(stored()[keys[0]!]?.edit).toBeUndefined();
  expect(stored()[keys[1]!]?.edit.value).toBe("P-2B");
  expect(stored()[keys[2]!]?.edit.value.value).toBe("125");
  expect(stored()[canonicalTargetKey(TARGET_CHW_HEAD)]?.suggestion).toBeTruthy();
  expect(stored()[canonicalTargetKey(TARGET_CHW_HEAD)]?.edit.value.value).toBe("51");
  expect(world.getValue(PUMP_1, PARAM_COMMENTS)).toBe("Inspection note");
  expect(world.getValue(PUMP_2, PARAM_MARK)).toBe("P-2");
  expect(world.getApplyCalls()).toBe(1);
});
