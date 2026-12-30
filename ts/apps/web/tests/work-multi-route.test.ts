import { describe, expect, test } from "vite-plus/test";
import { z } from "zod";
import {
  PARAMETER_VALUES_ROUTE,
  bindFile,
  bindWork,
  canonicalTargetKey,
  cellEditVersion,
  documentKeySchema,
  parameterValuesDocSchema,
  parameterValuesWork,
  settingsRouteState,
  type CanonicalTarget,
  type CellEditRequest,
  type Change,
  type RouteStatePatch,
  type ShellTimelineEvent,
} from "@pe/host-contracts/agent";
import { createPeClient } from "@pe/host-contracts/agent/pe-api";
import type { StateCellData } from "@pe/host-contracts/agent/slots";
import { gridRefusalOf, type GridCellEdit } from "@pe/ui/grid";
import { cellWords, proposals, workRows } from "../src/work/cell-words";
import { FeedClient } from "../src/work/feed";
import type { HistorySnapshot } from "../src/work/history";
import { recordedPointRows } from "../src/work/history-rail";
import { reviewTarget, reviewWrites } from "@pe/ui/parameters";
import { stageGridEdits } from "@pe/ui/parameters";
import { planSheetCommit, type SheetRow } from "../src/work/sheet";
import { timelineDestination, timelineMarkLabel } from "../src/work/shell-timeline";
import { openWork, openWorkSet, resolveWorkKey, type WorkDoor } from "../src/work/use-work";
import {
  resolveRestorableWorks,
  restorePatches,
  restoreRecordedWorks,
  type RestorableWork,
} from "../src/work/work-route";

class InMemoryFeedSource {
  private readonly target = new EventTarget();
  onerror: ((event: Event) => unknown) | null = null;

  addEventListener: EventSource["addEventListener"] = (
    type: string,
    listener: EventListenerOrEventListenerObject | ((event: MessageEvent) => unknown),
    options?: boolean | AddEventListenerOptions,
  ) => {
    this.target.addEventListener(type, listener as EventListenerOrEventListenerObject, options);
  };

  emit(type: "ping" | "gap" | "fact", payload: unknown) {
    this.target.dispatchEvent(new MessageEvent(type, { data: JSON.stringify(payload) }));
  }

  close() {}
}

function makeFeed() {
  const sources: InMemoryFeedSource[] = [];
  const client = new FeedClient(
    () => {
      const source = new InMemoryFeedSource();
      sources.push(source);
      return source;
    },
    () => 10,
  );
  return {
    client,
    emitPing: (seq = 1) => {
      const source = sources.at(-1);
      if (!source) throw new Error("Feed did not connect");
      source.emit("ping", { seq });
    },
  };
}

const flush = async () => {
  await new Promise((resolve) => setTimeout(resolve, 0));
  for (let i = 0; i < 6; i += 1) await Promise.resolve();
};

const jsonBody = <T>(body: BodyInit | null | undefined): T => {
  if (typeof body !== "string") throw new Error("Expected JSON string body");
  return JSON.parse(body) as T;
};

const DOC_A = documentKeySchema.parse("doc:C:/Projects/ModelA.rvt");
const DOC_B = documentKeySchema.parse("doc:C:/Projects/ModelB.rvt");
const TYPE_UID = "11111111-2222-3333-4444-555555555555-0000abcd";
const INST_UID = "11111111-2222-3333-4444-555555555555-0000ef01";
const FAN_TYPE_TARGET: CanonicalTarget = {
  ownerKind: "element-type",
  stableTargetId: TYPE_UID,
  parameterId: -1001001,
  scope: "type",
};
const FAN_INST_TARGET: CanonicalTarget = {
  ownerKind: "element",
  stableTargetId: INST_UID,
  parameterId: -1001002,
  scope: "instance",
};
const FAN_TYPE_KEY = canonicalTargetKey(FAN_TYPE_TARGET);
const FAN_INST_KEY = canonicalTargetKey(FAN_INST_TARGET);
const SETTINGS_KEY = bindFile({ home: "firm", path: "Settings/fans.json" });
const PARAMS_KEY = parameterValuesWork(DOC_A);

describe("multi-Work binding and combined seen submission", () => {
  test("resolveWorkKey preserves direct WorkKey bindings alongside legacy target/file bindings", () => {
    expect(resolveWorkKey(PARAMS_KEY, "schedules")).toEqual(PARAMS_KEY);
    expect(resolveWorkKey({ target: DOC_A }, "fans")).toEqual(bindWork("fans", DOC_A));
    expect(
      resolveWorkKey({ file: { home: "firm", path: "Settings/fans.json" } }, "settings"),
    ).toEqual(SETTINGS_KEY);
    expect(resolveWorkKey(null, "fans")).toBeNull();
  });

  test("openWorkSet binds parameter-values and settings and sends both seen handles in one /pe/cells/edit call", async () => {
    const { client: feedClient, emitPing } = makeFeed();
    const editRequests: CellEditRequest[] = [];
    let paramsRev = 3;
    let settingsRev = 7;

    const pe = createPeClient("", async (url, init) => {
      if (init?.method === "GET") {
        if (url.includes(`/pe/route-state/${PARAMETER_VALUES_ROUTE}`)) {
          return Response.json({
            doc: { targets: {} },
            revision: paramsRev,
            seq: 10,
            problems: [],
          });
        }
        return Response.json({
          doc: { fields: {} },
          revision: settingsRev,
          seq: 10,
          problems: [],
        });
      }
      expect(url).toContain("/pe/cells/edit");
      const body = jsonBody<CellEditRequest>(init?.body);
      editRequests.push(body);
      paramsRev += 1;
      settingsRev += 1;
      return Response.json({
        ok: true,
        gestureId: body.meta.gestureId,
        drafts: [
          { key: PARAMS_KEY, revision: paramsRev },
          { key: SETTINGS_KEY, revision: settingsRev },
        ],
      });
    });

    const set = openWorkSet(
      [
        { name: "parameters", key: PARAMS_KEY, schema: parameterValuesDocSchema },
        { name: "settings", key: SETTINGS_KEY, schema: settingsRouteState.schema },
      ],
      { product: PARAMETER_VALUES_ROUTE, surface: "schedules" },
      { feed: feedClient, client: pe },
    );

    const stop = set.start();
    emitPing(1);
    await flush();

    expect(set.seen()).toEqual([
      { key: PARAMS_KEY, revision: 3 },
      { key: SETTINGS_KEY, revision: 7 },
    ]);

    const outcome = await set.edit(
      [
        { target: { at: "parameter", canonical: FAN_TYPE_TARGET }, text: "450 CFM" },
        { target: { at: "setting", tier: "firm", owner: "fans", path: ["defaultEsp"] }, value: 2 },
      ],
      "Mixed paste",
    );

    expect(outcome).toEqual({ ok: true, revision: 4 });
    expect(editRequests).toHaveLength(1);
    expect(editRequests[0]?.meta.surface).toEqual({ kind: "route", id: "schedules" });
    expect(editRequests[0]?.seen).toEqual([
      { key: PARAMS_KEY, revision: 3 },
      { key: SETTINGS_KEY, revision: 7 },
    ]);

    const second = await set.edit(
      [{ target: { at: "parameter", canonical: FAN_TYPE_TARGET }, text: "460 CFM" }],
      "Follow-up edit",
    );
    expect(second).toEqual({ ok: true, revision: 5 });
    expect(editRequests[1]?.seen).toEqual([
      { key: PARAMS_KEY, revision: 4 },
      { key: SETTINGS_KEY, revision: 8 },
    ]);

    stop();
  });

  test("openWorkSet reloads all seen Works when /pe/cells/edit returns stale_revision", async () => {
    const { client: feedClient, emitPing } = makeFeed();
    let paramsRev = 1;
    let settingsRev = 2;
    let attempts = 0;

    const pe = createPeClient("", async (url, init) => {
      if (init?.method === "GET") {
        if (url.includes(`/pe/route-state/${PARAMETER_VALUES_ROUTE}`)) {
          return Response.json({
            doc: { targets: {} },
            revision: paramsRev,
            seq: 10,
            problems: [],
          });
        }
        return Response.json({ doc: { fields: {} }, revision: settingsRev, seq: 10, problems: [] });
      }
      attempts += 1;
      const body = jsonBody<CellEditRequest>(init?.body);
      if (attempts === 1) {
        paramsRev = 2;
        settingsRev = 5;
        return Response.json(
          {
            ok: false,
            kind: "refused",
            code: "stale_revision",
            error: "Draft moved",
            hint: "Retry",
            cells: [],
          },
          { status: 409 },
        );
      }
      expect(body.seen).toEqual([
        { key: PARAMS_KEY, revision: 2 },
        { key: SETTINGS_KEY, revision: 5 },
      ]);
      return Response.json({
        ok: true,
        gestureId: body.meta.gestureId,
        drafts: [
          { key: PARAMS_KEY, revision: 3 },
          { key: SETTINGS_KEY, revision: 6 },
        ],
      });
    });

    const set = openWorkSet(
      [
        { name: "parameters", key: PARAMS_KEY, schema: parameterValuesDocSchema },
        { name: "settings", key: SETTINGS_KEY, schema: settingsRouteState.schema },
      ],
      { product: PARAMETER_VALUES_ROUTE, surface: "schedules" },
      { feed: feedClient, client: pe },
    );

    const stop = set.start();
    emitPing(1);
    await flush();

    const first = await set.edit(
      [{ target: { at: "parameter", canonical: FAN_TYPE_TARGET }, text: "450 CFM" }],
      "Mixed edit",
    );
    expect(first).toMatchObject({
      ok: false,
      stale: true,
      error: "This changed while you were working. Review the updated values, then try again.",
    });
    await flush();

    const retry = await set.edit(
      [{ target: { at: "parameter", canonical: FAN_TYPE_TARGET }, text: "450 CFM" }],
      "Mixed edit",
    );
    expect(retry).toEqual({ ok: true, revision: 3 });

    stop();
  });
});

describe("screen-independent History and Restore", () => {
  test("recordedPointRows exposes checkpoints created on other screens or headlessly without refusing", () => {
    const pointId = "11111111-2222-4333-8444-555555555555";
    const otherScreenPoint = "22222222-2222-4333-8444-555555555555";
    const rows = recordedPointRows(
      {
        capturing: true,
        problem: null,
        unavailable: [],
        points: [
          {
            id: pointId,
            document: DOC_A,
            at: 1_700_000_000_000,
            takingRange: { start: 1, end: 2 },
            reason: { kind: "captured" },
            history: {
              address: DOC_A,
              poses: [
                {
                  instance: "inst-families",
                  route: "families",
                  page: {},
                  href: "/families",
                },
              ],
              publications: [],
            },
          },
          {
            id: otherScreenPoint,
            document: DOC_A,
            at: 1_700_000_100_000,
            takingRange: { start: 2, end: 3 },
            reason: { kind: "afterWrite", receipt: "act-1" },
            history: {
              address: DOC_A,
              poses: [],
              publications: [],
            },
          },
        ],
      },
      "schedules",
      new URLSearchParams("schedule=Fans&atInstance=old"),
      "/schedules",
    );

    expect(rows).toHaveLength(2);
    expect(rows[0]?.item.refusal).toBeUndefined();
    expect(rows[0]?.item.href).toContain("/schedules?");
    expect(rows[0]?.item.href).toContain(`at=${pointId}`);
    expect(rows[0]?.item.href).not.toContain("atInstance=");
    expect(rows[1]?.item.refusal).toBeUndefined();
    expect(rows[1]?.item.href).toContain(`at=${otherScreenPoint}`);
  });

  test("restore resolves bound WorkKeys across routes, rejects other documents, and removes post-checkpoint keys", async () => {
    const { client: feedClient, emitPing } = makeFeed();
    const appliedPatches: { readonly url: string; readonly patches: RouteStatePatch[] }[] = [];
    const flexibleSchema = z
      .object({
        targets: parameterValuesDocSchema.shape.targets,
        extraKey: z.string().optional(),
        basis: z.unknown().optional(),
      })
      .strict();

    const savedDoc = {
      targets: {
        [FAN_TYPE_KEY]: {
          target: FAN_TYPE_TARGET,
          name: "Airflow",
          edit: {
            value: {
              value: "450",
              unit: "autodesk.unit.unit:cubicFeetPerMinute-1.0.1",
              display: "450 CFM",
            },
            by: "human" as const,
            at: "2026-12-26T00:00:00.000Z",
            base: 1,
          },
        },
      },
    };
    const liveDoc = {
      targets: {
        ...savedDoc.targets,
        [FAN_INST_KEY]: {
          target: FAN_INST_TARGET,
          name: "Mark",
          edit: { value: "EF-9", by: "human" as const, at: "2026-12-26T00:05:00.000Z", base: 2 },
        },
      },
      extraKey: "added-after-checkpoint",
      basis: { preserved: true },
    };

    const pe = createPeClient("", async (url, init) => {
      if (init?.method === "GET") {
        return Response.json({ doc: liveDoc, revision: 4, seq: 10, problems: [] });
      }
      const body = jsonBody<{ patches: RouteStatePatch[] }>(init?.body);
      appliedPatches.push({ url, patches: body.patches });
      return Response.json({ ok: true, revision: 5, doc: savedDoc, problems: [] });
    });

    const work = openWork(PARAMS_KEY, flexibleSchema, { feed: feedClient, client: pe });
    const stop = work.start();
    emitPing(1);
    await flush();

    const snapshot: HistorySnapshot = {
      point: {
        id: "33333333-2222-4333-8444-555555555555",
        document: DOC_A,
        at: 1_700_000_000_000,
        takingRange: { start: 1, end: 2 },
        reason: { kind: "captured" },
        history: {
          address: DOC_A,
          poses: [{ instance: "families-1", route: "families", page: {}, href: "/families" }],
          publications: [],
        },
      },
      work: [
        {
          handle: { key: PARAMS_KEY, revision: 2 },
          revision: 2,
          doc: savedDoc,
        },
      ],
    };

    const bound: RestorableWork[] = [
      {
        key: PARAMS_KEY,
        schema: flexibleSchema,
        restoreLabel: "Restore recorded parameter values",
        restore: work.restore,
      },
    ];

    expect(resolveRestorableWorks(DOC_B, bound, snapshot)).toEqual([]);
    expect(resolveRestorableWorks(DOC_A, bound, snapshot)).toHaveLength(1);

    const failure = await restoreRecordedWorks(DOC_A, bound, snapshot);
    expect(failure).toBeNull();
    expect(appliedPatches).toHaveLength(1);
    expect(appliedPatches[0]?.url).toContain(`/pe/route-state/${PARAMETER_VALUES_ROUTE}/apply`);

    const patches = appliedPatches[0]!.patches;
    const targetsPatch = patches.find((p) => p.path.length === 1 && p.path[0] === "targets");
    expect(targetsPatch).toBeDefined();
    expect(Object.keys((targetsPatch?.value as Record<string, unknown>) ?? {})).toEqual([
      FAN_TYPE_KEY,
    ]);
    const deletedExtra = patches.find((p) => p.path.length === 1 && p.path[0] === "extraKey");
    expect(deletedExtra).toEqual({ path: ["extraKey"] });
    expect("value" in deletedExtra!).toBe(false);
    expect(patches.some((p) => p.path[0] === "basis")).toBe(false);

    expect(restorePatches({ a: 1 }, { a: 2, added: 3, basis: "keep" })).toEqual([
      { path: ["a"], value: 1 },
      { path: ["added"] },
    ]);

    stop();
  });

  test("restoreRecordedWorks restores multiple bound Works together and aborts before writing if any schema fails", async () => {
    const calls: string[] = [];
    const snapshot: HistorySnapshot = {
      point: {
        id: "44444444-2222-4333-8444-555555555555",
        document: DOC_A,
        at: 1_700_000_000_000,
        takingRange: { start: 1, end: 2 },
        reason: { kind: "captured" },
        history: { address: DOC_A, poses: [], publications: [] },
      },
      work: [
        { handle: { key: PARAMS_KEY, revision: 1 }, revision: 1, doc: { targets: {} } },
        { handle: { key: SETTINGS_KEY, revision: 2 }, revision: 2, doc: { fields: {} } },
      ],
    };

    const goodBound: RestorableWork[] = [
      {
        key: PARAMS_KEY,
        schema: parameterValuesDocSchema,
        restoreLabel: "Restore parameters",
        restore: async () => {
          calls.push("parameters");
          return { ok: true, revision: 2 };
        },
      },
      {
        key: SETTINGS_KEY,
        schema: settingsRouteState.schema,
        restoreLabel: "Restore settings",
        restore: async () => {
          calls.push("settings");
          return { ok: true, revision: 3 };
        },
      },
    ];
    expect(await restoreRecordedWorks(DOC_A, goodBound, snapshot)).toBeNull();
    expect(calls).toEqual(["parameters", "settings"]);

    calls.length = 0;
    const badSnapshot: HistorySnapshot = {
      ...snapshot,
      work: [
        { handle: { key: PARAMS_KEY, revision: 1 }, revision: 1, doc: { targets: {} } },
        {
          handle: { key: SETTINGS_KEY, revision: 2 },
          revision: 2,
          doc: { fields: "not-an-object" },
        },
      ],
    };
    expect(await restoreRecordedWorks(DOC_A, goodBound, badSnapshot)).toBe(
      "Cannot restore: recorded Work does not match the current schema",
    );
    expect(calls).toEqual([]);
  });
});

describe("Sheet atomic locked-cell refusal and clear vs drop intent", () => {
  const makeRow = (id: string, label: string, refusal?: string): SheetRow => {
    const cell: StateCellData = {
      binding: "flow",
      row: `UniqueId:${TYPE_UID}`,
      home: { at: "parameter", parameter: "Airflow" },
      domain: { kind: "number", unit: "cfm" },
      value: 500,
      model: 500,
      pending: null,
      drift: { modelDrift: false, stagedDiffersFromModel: false },
      freshness: "fresh",
      source: "model",
    };
    return { id, cell, label, refusal, choices: [] };
  };

  test("planSheetCommit rejects the whole gesture atomically when any cell is locked and never calls work.edit", async () => {
    const rows = [
      makeRow("flow:open", "EF-1 Airflow"),
      makeRow("flow:locked", "EF-2 Airflow", "Parameter is read-only in group"),
    ];
    const edits: GridCellEdit[] = [
      {
        rowId: "flow:open",
        columnKey: "value",
        coord: { row: 0, col: 1 },
        value: "450",
        intent: "value",
      },
      {
        rowId: "flow:locked",
        columnKey: "value",
        coord: { row: 1, col: 1 },
        value: "450",
        intent: "value",
      },
    ];

    const planned = planSheetCommit(rows, edits, {
      targetOf: (row) => ({ at: "cell", product: "fans", cell: "flow", subject: row.id }),
      lockOf: (row) => row.refusal ?? null,
      settingLock: "Locked",
      closed: null,
    });

    expect(planned.ok).toBe(false);
    if (planned.ok) return;
    const surfaced = gridRefusalOf(planned.refused);
    expect(surfaced).toMatchObject({
      rowId: "flow:locked",
      columnKey: "value",
      reason: "Parameter is read-only in group",
    });

    let editCalls = 0;
    const door: WorkDoor = {
      key: PARAMS_KEY,
      doc: {},
      revision: 1,
      loading: false,
      error: null,
      apply: async () => ({ ok: true, revision: 2 }),
      edit: async () => {
        editCalls += 1;
        return { ok: true, revision: 2 };
      },
      restore: async () => ({ ok: true, revision: 2 }),
      step: async () => null,
    };
    expect(editCalls).toBe(0);
    expect(door.key).toEqual(PARAMS_KEY);

    const gridLockedPlan = planSheetCommit(
      [makeRow("flow:open", "EF-1 Airflow")],
      [
        {
          rowId: "flow:open",
          columnKey: "value",
          coord: { row: 0, col: 1 },
          value: "450",
          intent: "value",
          locked: true,
          lockReason: "Locked in Revit workset",
        },
      ],
      {
        targetOf: () => ({ at: "parameter", canonical: FAN_TYPE_TARGET }),
        lockOf: () => null,
        settingLock: "Locked",
        closed: null,
      },
    );
    expect(gridLockedPlan.ok).toBe(false);
    if (!gridLockedPlan.ok) {
      expect(gridLockedPlan.refused[0]?.reason).toBe("Locked in Revit workset");
    }
  });

  test("planSheetCommit and stageGridEdits distinguish drop-draft vs clear vs value intents and labels", async () => {
    const rows = [makeRow("flow:fan1", "EF-1 Airflow")];
    const targetOf = () => ({ at: "parameter" as const, canonical: FAN_TYPE_TARGET });
    const resolve = { targetOf, lockOf: () => null, settingLock: "Locked", closed: null };

    const dropPlan = planSheetCommit(
      rows,
      [
        {
          rowId: "flow:fan1",
          columnKey: "value",
          coord: { row: 0, col: 1 },
          value: "",
          intent: "drop-draft",
        },
      ],
      resolve,
    );
    expect(dropPlan.ok).toBe(true);
    if (!dropPlan.ok) return;
    expect(dropPlan.label).toBe("Drop draft for EF-1 Airflow");
    expect(dropPlan.sent[0]?.write).toEqual({
      target: { at: "parameter", canonical: FAN_TYPE_TARGET },
      drop: true,
    });

    const clearPlan = planSheetCommit(
      rows,
      [
        {
          rowId: "flow:fan1",
          columnKey: "value",
          coord: { row: 0, col: 1 },
          value: "",
          intent: "clear",
        },
      ],
      resolve,
    );
    expect(clearPlan.ok).toBe(true);
    if (!clearPlan.ok) return;
    expect(clearPlan.label).toBe("Clear EF-1 Airflow");
    expect(clearPlan.sent[0]?.write).toEqual({
      target: { at: "parameter", canonical: FAN_TYPE_TARGET },
      clear: true,
    });

    const sentPayloads: { writes: unknown; label?: string }[] = [];
    const door: WorkDoor = {
      key: PARAMS_KEY,
      doc: {},
      revision: 1,
      loading: false,
      error: null,
      apply: async () => ({ ok: true, revision: 2 }),
      edit: async (writes, label) => {
        sentPayloads.push({ writes, label });
        return { ok: true, revision: 2 };
      },
      restore: async () => ({ ok: true, revision: 2 }),
      step: async () => null,
    };
    expect(await stageGridEdits(door, dropPlan.sent, dropPlan.label)).toEqual([]);
    expect(await stageGridEdits(door, clearPlan.sent, clearPlan.label)).toEqual([]);
    expect(sentPayloads).toEqual([
      {
        writes: [{ target: { at: "parameter", canonical: FAN_TYPE_TARGET }, drop: true }],
        label: "Drop draft for EF-1 Airflow",
      },
      {
        writes: [{ target: { at: "parameter", canonical: FAN_TYPE_TARGET }, clear: true }],
        label: "Clear EF-1 Airflow",
      },
    ]);
  });
});

describe("ReviewList exact expectedVersion and parameter-values copy", () => {
  test("reviewWrites attaches exact cellEditVersion(suggestion) for parameter-values, settings, and product cells", () => {
    const paramEdit: Change = {
      value: {
        value: "450",
        unit: "autodesk.unit.unit:cubicFeetPerMinute-1.0.1",
        display: "450 CFM",
      },
      by: "pea",
      at: "2026-12-26T00:00:00.000Z",
      base: 2,
      gesture: "g-1",
    };
    const paramDoc = {
      targets: {
        [FAN_TYPE_KEY]: {
          target: FAN_TYPE_TARGET,
          name: "Airflow",
          suggestion: paramEdit,
        },
      },
    };
    const [paramGroup] = proposals(paramDoc);
    expect(paramGroup).toHaveLength(1);
    expect(reviewTarget(PARAMS_KEY, paramGroup![0]!)).toEqual({
      at: "parameter",
      canonical: FAN_TYPE_TARGET,
    });
    expect(reviewWrites(PARAMS_KEY, paramGroup!, "accept")).toEqual([
      {
        target: { at: "parameter", canonical: FAN_TYPE_TARGET },
        review: "accept",
        expectedVersion: cellEditVersion(paramEdit),
      },
    ]);
    expect(reviewWrites(PARAMS_KEY, paramGroup!, "reject")).toEqual([
      {
        target: { at: "parameter", canonical: FAN_TYPE_TARGET },
        review: "reject",
        expectedVersion: cellEditVersion(paramEdit),
      },
    ]);

    const settingEdit: Change = { value: 2.5, by: "pea", at: "2026-12-26T00:01:00.000Z", base: 4 };
    const [settingGroup] = proposals({ fields: { "/defaultEsp": { suggestion: settingEdit } } });
    expect(reviewWrites(SETTINGS_KEY, settingGroup!, "accept")).toEqual([
      {
        target: { at: "setting", tier: "firm", owner: "fans", path: ["defaultEsp"] },
        review: "accept",
        expectedVersion: cellEditVersion(settingEdit),
      },
    ]);

    const fansKey = bindWork("fans", DOC_A);
    const fanEdit: Change = { value: 420, by: "pea", at: "2026-12-26T00:02:00.000Z", base: 1 };
    const [fanGroup] = proposals({
      equipmentFlows: { [`UniqueId:${INST_UID}`]: { suggestion: fanEdit } },
    });
    expect(reviewWrites(fansKey, fanGroup!, "accept")).toEqual([
      {
        target: {
          at: "cell",
          product: "fans",
          cell: "equipmentFlows",
          subject: `UniqueId:${INST_UID}`,
        },
        review: "accept",
        expectedVersion: cellEditVersion(fanEdit),
      },
    ]);
  });

  test("cellWords and shell-timeline provide human parameter-values labels, cleared copy, and destinations", () => {
    const words = cellWords(PARAMETER_VALUES_ROUTE, (id) => (id === TYPE_UID ? "EF-1 Type" : null));
    expect(words.label(["targets", FAN_TYPE_KEY])).toBe("EF-1 Type · type parameter -1001001");
    expect(words.label(["targets", FAN_TYPE_KEY], ["Airflow"])).toBe("EF-1 Type · Airflow (type)");

    const left = {
      targets: {
        [FAN_TYPE_KEY]: {
          target: FAN_TYPE_TARGET,
          name: "Airflow",
          edit: {
            value: {
              value: "500",
              unit: "autodesk.unit.unit:cubicFeetPerMinute-1.0.1",
              display: "500 CFM",
            },
            by: "human" as const,
          },
        },
      },
    };
    const right = {
      targets: {
        [FAN_TYPE_KEY]: {
          target: FAN_TYPE_TARGET,
          name: "Airflow",
          edit: { delete: true as const, by: "human" as const },
        },
      },
    };
    expect(workRows(words, left, right).rows).toEqual([
      {
        path: ["targets", FAN_TYPE_KEY],
        label: "EF-1 Type · Airflow (type)",
        before: "500 CFM",
        after: "cleared",
        status: "changed",
      },
    ]);

    const workTarget = { kind: "work" as const, work: PARAMS_KEY, revision: 4 };
    expect(timelineDestination(workTarget, DOC_A, "/fans")).toBe(
      `/families?target=${encodeURIComponent(DOC_A)}`,
    );
    expect(timelineDestination(workTarget, DOC_A, "/schedules")).toBe(
      `/schedules?target=${encodeURIComponent(DOC_A)}`,
    );

    const event: ShellTimelineEvent = {
      lane: "work",
      kind: "work-edit",
      at: 1_700_000_000_000,
      label: "Edit Airflow",
      detail: null,
      scope: { document: DOC_A },
      source: { owner: "work", id: "w-1", revision: 4 },
      target: workTarget,
      actor: { kind: "pea", thread: "t-1" },
    };
    expect(timelineMarkLabel(event, false)).toContain("Parameter values r4");
  });
});
