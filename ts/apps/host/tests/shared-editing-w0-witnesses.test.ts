import {
  bindFile,
  bindWork,
  cellEditRequestSchema,
  documentKeySchema,
  draftCellSchema,
  parameterValuesWork,
  uniqueIdSchema,
  type ActionReceipt,
  type CellEditRequest,
  type CellTarget,
  type WorkEdit,
  type WorkHandle,
} from "@pe/host-contracts/agent";
import type { SheetSlotData } from "@pe/host-contracts/agent/slots";
import { subjectCode } from "@pe/host-contracts/agent/subject-ref";
import type { RevitApplyParameterValues } from "@pe/host-contracts/generated";
import {
  hostCoreLayer,
  RunRegistry,
  workAuthor,
  WorkRead,
  WorkRoutes,
  WorkWrite,
  writer,
} from "@pe/host-core";
import { FeedDepsNoopLayer } from "@pe/host-core/reads";
import { RouteWorkspace, type RouteWorkspaceRegistration } from "@pe/runtime";
import { Context, Effect, Exit, Layer, Scope } from "effect";
import { randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, onTestFinished, test } from "vite-plus/test";
import { z } from "zod";
import { projectWorks } from "../../../packages/host-core/src/journal/work-timeline.ts";
import { createInMemoryTestLayer } from "../../../packages/host-core/tests/in-memory-layer.ts";
import { createRouteRegistrations } from "../src/catalog/routes.ts";
import { cellEditor } from "../src/cell-edit.ts";
import { resolveDesktopHostConfig } from "../src/desktop-config.ts";
import { desktopContentStoreLayer } from "../src/local/content-store.ts";
import { sheetExecutors } from "../src/slots/sheet.ts";
import {
  bootHost,
  DOC_FENCE,
  DOC_KEY,
  jsonReply,
  SESSION_ID,
  type ExchangeFn,
} from "./action-host.ts";
import { settle } from "./effect-test.ts";
import { bootFans, fanWorld } from "./fans-put-back-world.ts";

const docTarget = { kind: "document" as const, key: DOC_KEY, fence: DOC_FENCE };

async function bootSheetHarness(exchange: ExchangeFn) {
  const host = await bootHost({ exchange });
  onTestFinished(() => host.close());

  const sheet: SheetSlotData = {
    draft: true,
    bindings: {
      rows: {
        per: "subject",
        home: { at: "parameter", parameter: "Airflow" },
        domain: { kind: "number", unit: "CFM" },
      },
    },
  };
  const registration: RouteWorkspaceRegistration = {
    spec: {
      route: "param-sheet",
      title: "Param Sheet",
      description: "Param Sheet",
      scopeKind: "document",
      schema: z.object({
        rows: z
          .record(
            z.string(),
            z.object({ edit: z.object({ value: z.number(), by: z.string() }).optional() }),
          )
          .default({}),
      }),
      editable: [["rows"]],
    },
    sheet,
  };

  const workspace = new RouteWorkspace({
    registrations: [registration],
    workRead: Context.get(host.services, WorkRead),
    workWrite: Context.get(host.services, WorkWrite),
    workRoutes: Context.get(host.services, WorkRoutes),
    run: (eff) => settle(eff.pipe(Effect.provide(FeedDepsNoopLayer))),
  });
  await workspace.ready;

  const by = await settle(
    writer({
      requestId: randomUUID(),
      caller: { kind: "human", via: "local" },
      readOnly: false,
    }).pipe(Effect.provideContext(host.services)),
  );
  const key = bindWork("param-sheet", DOC_KEY);
  const cmds = sheetExecutors(host.fleet, { workspace });

  const stageRows = async (rows: Record<string, { edit: { value: number; by: string } }>) => {
    const view = await workspace.view(key, "param-sheet");
    const published = await workspace.publish(
      key,
      "param-sheet",
      by,
      Object.entries(rows).map(([subj, cell]) => ({ path: ["rows", subj], value: cell })),
      view?.revision ?? 0,
    );
    expect(published, JSON.stringify(published)).toMatchObject({ ok: true });
    const next = await workspace.view(key, "param-sheet");
    return { key, revision: next!.revision };
  };

  const runCmd = (name: "sheet.plan" | "sheet.apply", handle: WorkHandle, previewRef?: string) =>
    settle(
      host.journal
        .execute(cmds[name]!, { work: handle }, by, {
          target: { ...docTarget, session: SESSION_ID },
          ...(previewRef ? { previewRef } : {}),
        })
        .pipe(Effect.provide(FeedDepsNoopLayer), Effect.provideContext(host.services)),
    );

  return { host, workspace, key, stageRows, runCmd };
}

async function openCellEditHarness() {
  const document = documentKeySchema.parse("w0-cell-edit");
  const product = bindWork("plant", document);
  const typeUid = uniqueIdSchema.parse("11111111-2222-3333-4444-555555555555-0000abcd");
  const flow = { kind: "number", unit: "CFM" } as const;
  const plantSheet = {
    draft: true,
    bindings: {
      flows: { home: { at: "parameter", parameter: "Flow" }, domain: flow, per: "subject" },
    },
  } as const;
  const plantSchema = z.strictObject({
    flows: z
      .record(z.string(), draftCellSchema(z.number().positive(), { deletable: true }))
      .default({}),
  });

  const previous = process.env.PE_TOOLS_SHARED_ROOT;
  const firm = join(
    mkdtempSync(join(process.env.PE_TOOLS_PRODUCT_HOME!, "..", "firm-w0-")),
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
      },
    ],
    workRead: Context.get(ctx, WorkRead),
    workWrite: Context.get(ctx, WorkWrite),
    workRoutes: Context.get(ctx, WorkRoutes),
    run: (effect) => settle(effect.pipe(Effect.provide(FeedDepsNoopLayer))),
  });
  await workspace.ready;

  const by = await settle(
    writer({
      caller: { kind: "human", via: "local" },
      requestId: randomUUID(),
      readOnly: false,
    }).pipe(Effect.provideService(RunRegistry, Context.get(ctx, RunRegistry))),
  );
  const edit = cellEditor({
    workspace,
    documents: async () => [],
    admit: async () => null,
    closed: () => null,
  });
  const plant = async () => plantSchema.parse((await workspace.view(product, "plant"))?.doc ?? {});
  const seenPlant = async (): Promise<WorkHandle[]> => [
    { key: product, revision: (await workspace.view(product, "plant"))?.revision ?? 0 },
  ];

  return { document, product, typeUid, workspace, edit, by, plant, seenPlant };
}

describe("Wave 0 shared-editing baseline witnesses", () => {
  test("W0-1: staging a type parameter on an instance row must send current.uniqueId on revit.apply.parameter-values", async () => {
    const instanceUid = uniqueIdSchema.parse("inst-fan-1");
    const subj = subjectCode({ keyKind: "UniqueId", key: instanceUid });
    let appliedEdits: RevitApplyParameterValues.Req.ParameterValueEdit[] = [];

    const h = await bootSheetHarness((_sessionId, req) => {
      const parsed = JSON.parse(req.body || "{}") as {
        requestId?: string;
        key?: string;
        body?: RevitApplyParameterValues.Req.Request;
      };
      if (parsed.key === "revit.detail.parameter-values") {
        return jsonReply({
          requestId: parsed.requestId ?? "req-plan",
          key: parsed.key,
          verdict: "ok",
          result: {
            applied: 0,
            dryRun: true,
            results: [
              {
                index: 0,
                ok: true,
                current: {
                  elementId: 200,
                  uniqueId: "type-1",
                  parameterId: -1001,
                  parameterName: "Airflow",
                  storageType: "Double",
                  isReadOnly: false,
                  hasValue: true,
                  rawValue: "500",
                  scope: "type",
                },
              },
            ],
          },
        });
      }
      if (parsed.key === "revit.apply.parameter-values") {
        appliedEdits = parsed.body?.edits ?? [];
        return jsonReply({
          requestId: parsed.requestId ?? "req-apply",
          key: parsed.key,
          verdict: "ok",
          result: {
            applied: 1,
            dryRun: false,
            results: [
              {
                index: 0,
                ok: true,
                current: {
                  elementId: 200,
                  uniqueId: "type-1",
                  parameterId: -1001,
                  parameterName: "Airflow",
                  storageType: "Double",
                  isReadOnly: false,
                  hasValue: true,
                  rawValue: "500",
                  scope: "type",
                },
                kept: {
                  elementId: 200,
                  uniqueId: "type-1",
                  parameterId: -1001,
                  parameterName: "Airflow",
                  storageType: "Double",
                  isReadOnly: false,
                  hasValue: true,
                  rawValue: "450",
                  scope: "type",
                },
              },
            ],
          },
        });
      }
      return jsonReply({
        requestId: parsed.requestId ?? "req",
        key: parsed.key,
        verdict: "ok",
        result: {},
      });
    });

    const handle = await h.stageRows({ [subj]: { edit: { value: 450, by: "human" } } });
    const plan = await h.runCmd("sheet.plan", handle);
    expect(plan.state).toBe("succeeded");
    const apply = await h.runCmd("sheet.apply", handle, plan.id);
    expect(apply.state).toBe("succeeded");
    expect(appliedEdits).toHaveLength(1);
    expect(appliedEdits[0]).toMatchObject({
      uniqueId: "type-1",
      elementId: 200,
      parameterId: -1001,
      expected: { uniqueId: "type-1" },
    });
    expect(appliedEdits[0]).not.toHaveProperty("parameterName");
  });

  test("W0-2: partial failure in revit.apply.parameter-values retires only ok:true edits and keeps failed edits staged", async () => {
    const subjA = subjectCode({ keyKind: "UniqueId", key: uniqueIdSchema.parse("inst-a") });
    const subjB = subjectCode({ keyKind: "UniqueId", key: uniqueIdSchema.parse("inst-b") });

    const currentA = {
      elementId: 101,
      uniqueId: "inst-a",
      parameterId: -1001,
      parameterName: "Airflow",
      storageType: "Double",
      isReadOnly: false,
      hasValue: true,
      rawValue: "300",
      scope: "instance",
    };
    const currentB = {
      elementId: 102,
      uniqueId: "inst-b",
      parameterId: -1001,
      parameterName: "Airflow",
      storageType: "Double",
      isReadOnly: false,
      hasValue: true,
      rawValue: "400",
      scope: "instance",
    };

    const h = await bootSheetHarness((_sessionId, req) => {
      const parsed = JSON.parse(req.body || "{}") as { requestId?: string; key?: string };
      if (parsed.key === "revit.detail.parameter-values") {
        return jsonReply({
          requestId: parsed.requestId ?? "req-plan",
          key: parsed.key,
          verdict: "ok",
          result: {
            applied: 0,
            dryRun: true,
            results: [
              { index: 0, ok: true, current: currentA },
              { index: 1, ok: true, current: currentB },
            ],
          },
        });
      }
      return jsonReply({
        requestId: parsed.requestId ?? "req-apply",
        key: parsed.key ?? "revit.apply.parameter-values",
        verdict: "ok",
        result: {
          applied: 1,
          dryRun: false,
          results: [
            { index: 0, ok: true, current: currentA, kept: { ...currentA, rawValue: "450" } },
            { index: 1, ok: false, error: "Parameter is read-only", current: currentB },
          ],
        },
      });
    });

    const handle = await h.stageRows({
      [subjA]: { edit: { value: 450, by: "human" } },
      [subjB]: { edit: { value: 550, by: "human" } },
    });
    const plan = await h.runCmd("sheet.plan", handle);
    expect(plan.state).toBe("succeeded");
    const apply = await h.runCmd("sheet.apply", handle, plan.id);
    expect(apply.state).toBe("succeeded");

    const after = await h.workspace.view(h.key, "param-sheet");
    const rows = (after?.doc as { rows?: Record<string, { edit?: { value: number } }> })?.rows;
    expect(rows?.[subjA]?.edit).toBeUndefined();
    expect(rows?.[subjB]?.edit?.value).toBe(550);
  });

  test("W0-3a: sheet.plan surfaces hidden type reach (types) from revit.detail.parameter-values", async () => {
    const subj = subjectCode({ keyKind: "UniqueId", key: uniqueIdSchema.parse("fan-1") });
    const reach = [
      {
        uniqueId: "type-fan-1",
        name: "EF-1",
        placedUniqueIds: ["fan-1", "fan-2", "fan-3", "fan-4", "fan-5", "fan-6"],
      },
    ];

    const h = await bootSheetHarness((_sessionId, req) => {
      const parsed = JSON.parse(req.body || "{}") as { requestId?: string; key?: string };
      return jsonReply({
        requestId: parsed.requestId ?? "req-plan",
        key: parsed.key ?? "revit.detail.parameter-values",
        verdict: "ok",
        result: {
          applied: 0,
          dryRun: true,
          types: reach,
          results: [
            {
              index: 0,
              ok: true,
              current: {
                elementId: 200,
                uniqueId: "type-fan-1",
                parameterId: -1001,
                parameterName: "Airflow",
                storageType: "Double",
                isReadOnly: false,
                hasValue: true,
                rawValue: "500",
                scope: "type",
              },
            },
          ],
        },
      });
    });

    const handle = await h.stageRows({ [subj]: { edit: { value: 450, by: "human" } } });
    const plan = await h.runCmd("sheet.plan", handle);
    expect(plan.state).toBe("succeeded");
    const result = ("result" in plan ? plan.result : null) as { types?: unknown } | null;
    expect(result?.types).toEqual(reach);
  });

  test("W0-3b: applying Target A succeeds while an unrelated staged draft Target B stays untouched", async () => {
    const subjA = subjectCode({ keyKind: "UniqueId", key: uniqueIdSchema.parse("fan-a") });
    const subjB = subjectCode({ keyKind: "UniqueId", key: uniqueIdSchema.parse("fan-b") });

    const currentA = {
      elementId: 101,
      uniqueId: "fan-a",
      parameterId: -1001,
      parameterName: "Airflow",
      storageType: "Double",
      isReadOnly: false,
      hasValue: true,
      rawValue: "500",
      scope: "instance",
    };
    const currentB = {
      elementId: 102,
      uniqueId: "fan-b",
      parameterId: -1001,
      parameterName: "Airflow",
      storageType: "Double",
      isReadOnly: false,
      hasValue: true,
      rawValue: "600",
      scope: "instance",
    };

    const h = await bootSheetHarness((_sessionId, req) => {
      const parsed = JSON.parse(req.body || "{}") as {
        requestId?: string;
        key?: string;
        body?: RevitApplyParameterValues.Req.Request;
      };
      const edits = parsed.body?.edits ?? [];
      const results = edits.map((edit, index) => {
        const current = edit.uniqueId === "fan-b" ? currentB : currentA;
        return parsed.key === "revit.detail.parameter-values"
          ? { index, ok: true, current }
          : { index, ok: true, current, kept: { ...current, rawValue: edit.value ?? "" } };
      });
      return jsonReply({
        requestId: parsed.requestId ?? "req",
        key: parsed.key ?? "revit.detail.parameter-values",
        verdict: "ok",
        result: {
          applied: parsed.key === "revit.apply.parameter-values" ? results.length : 0,
          dryRun: parsed.key === "revit.detail.parameter-values",
          results,
        },
      });
    });

    const handleA = await h.stageRows({ [subjA]: { edit: { value: 450, by: "human" } } });
    const planA = await h.runCmd("sheet.plan", handleA);
    expect(planA.state).toBe("succeeded");

    const handleWithB = await h.stageRows({ [subjB]: { edit: { value: 750, by: "human" } } });
    const applyA = await h.runCmd("sheet.apply", handleWithB, planA.id);
    expect(applyA.state).toBe("succeeded");

    const after = await h.workspace.view(h.key, "param-sheet");
    const rows = (after?.doc as { rows?: Record<string, { edit?: { value: number } }> })?.rows;
    expect(rows?.[subjA]?.edit).toBeUndefined();
    expect(rows?.[subjB]?.edit?.value).toBe(750);
  });

  test("W0-4a: put-back partial failure keeps the staged putBack restoration cell instead of retiring it", async () => {
    const world = fanWorld(
      null,
      {},
      {
        "revit.detail.parameter-values": ({ edits }: RevitApplyParameterValues.Req.Request) => ({
          applied: 0,
          dryRun: true,
          results: edits.map(({ expected }, index) => ({ index, ok: true, current: expected })),
        }),
      },
    );
    const host = await bootFans({
      ...world,
      exchange: (session, request) => {
        if (JSON.parse(request.body || "{}").key === "ducts.put-back")
          world.held["equipment-flow"] = 95;
        return world.exchange(session, request);
      },
    });
    onTestFinished(() => host.close());

    await host.write(120);
    const values = await host.written();
    expect(values).toHaveLength(2);
    const result = await host.putBack(values);
    expect(result.state, result.error).toBe("succeeded");
    expect(result.result.value.values).toMatchObject([{ putBack: true }, { putBack: false }]);

    const docAfter = (await host.doc()) as { putBack?: { edit?: unknown } };
    expect(docAfter.putBack?.edit).toBeDefined();
  });

  test("W0-4b: put-back preview invokes a live Revit check against the current parameter value", async () => {
    const world = fanWorld(
      null,
      {},
      {
        "revit.detail.parameter-values": ({ edits }: RevitApplyParameterValues.Req.Request) => ({
          applied: 0,
          dryRun: true,
          results: edits.map(({ expected }, index) => ({
            index,
            ok: true,
            current:
              index === 1
                ? { ...expected, rawValue: String(world.held["equipment-flow"]) }
                : expected,
          })),
        }),
      },
    );
    const liveCalls: string[] = [];
    let tracking = false;
    const wrappedWorld = {
      ...world,
      exchange: ((sessionId, req) => {
        if (tracking) {
          const parsed = JSON.parse(req.body || "{}") as { key?: string };
          if (parsed.key) liveCalls.push(parsed.key);
        }
        return world.exchange(sessionId, req);
      }) satisfies ExchangeFn,
    };
    const host = await bootFans(wrappedWorld);
    onTestFinished(() => host.close());

    await host.write(120);
    const values = await host.written();
    world.held["equipment-flow"] = 95;

    await host.stage("Put back", [
      {
        path: ["putBack", "edit"],
        value: {
          value: {
            values: values.map(({ receipt, value: { wrote } }) => ({
              receipt,
              uniqueId: wrote.uniqueId,
              parameterId: wrote.parameterId,
            })),
          },
        },
      },
    ]);

    tracking = true;
    const plan = await host.act("fans.plan-put-back", await host.workHandle());
    tracking = false;

    expect(liveCalls).toContain("revit.detail.parameter-values");
    expect(plan.error).toContain("The written value changed");
  });

  test.fails("W0-5a: cellEditor routes { at: 'parameter' } without a product binding into shared parameter-values Work", async () => {
    const h = await openCellEditHarness();
    const sharedKey = parameterValuesWork(h.document);
    expect(h.workspace.spec("parameter-values")).toBeDefined();
    const target: CellTarget = { at: "parameter", element: h.typeUid, parameter: "Flow" };
    const req: CellEditRequest = {
      edits: [{ target, value: 450 }],
      seen: [{ key: sharedKey, revision: 0 }],
      meta: { surface: { kind: "route", id: "sheet" }, gestureId: "g-w0-5a" },
    };
    const result = await h.edit(req, h.by);
    expect(result).toMatchObject({ ok: true });
  });

  test.fails("W0-5b: cellEditor accepts unit-bearing text like '450 CFM' on a measured number cell", async () => {
    const h = await openCellEditHarness();
    const target: CellTarget = { at: "parameter", element: h.typeUid, parameter: "Flow" };
    const req: CellEditRequest = {
      product: "plant",
      edits: [{ target, text: "450 CFM" }],
      seen: await h.seenPlant(),
      meta: { surface: { kind: "route", id: "plant" }, gestureId: "g-w0-5b" },
    };
    const result = await h.edit(req, h.by);
    expect(result).toMatchObject({ ok: true });
    const row = subjectCode({ keyKind: "UniqueId", key: h.typeUid });
    expect((await h.plant()).flows[row]?.edit?.value).toBe(450);
  });

  test.fails("W0-5c: cellEditor distinguishes { clear: true } (stage a clear-in-Revit edit) from dropping the draft", async () => {
    const h = await openCellEditHarness();
    const target: CellTarget = { at: "parameter", element: h.typeUid, parameter: "Flow" };
    const row = subjectCode({ keyKind: "UniqueId", key: h.typeUid });

    const first = await h.edit(
      {
        product: "plant",
        edits: [{ target, value: 450 }],
        seen: await h.seenPlant(),
        meta: { surface: { kind: "route", id: "plant" }, gestureId: "g-w0-5c-stage" },
      },
      h.by,
    );
    expect(first).toMatchObject({ ok: true });

    const cleared = await h.edit(
      {
        product: "plant",
        edits: [{ target, clear: true }],
        seen: await h.seenPlant(),
        meta: { surface: { kind: "route", id: "plant" }, gestureId: "g-w0-5c-clear" },
      },
      h.by,
    );
    expect(cleared).toMatchObject({ ok: true });
    expect((await h.plant()).flows[row]?.edit).toMatchObject({ delete: true });
    const dropParsed = cellEditRequestSchema.safeParse({
      product: "plant",
      edits: [{ target, drop: true }],
      seen: await h.seenPlant(),
      meta: { surface: { kind: "route", id: "plant" }, gestureId: "g-w0-5c-drop" },
    });
    expect(dropParsed.success).toBe(true);
  });

  test("W0-6: work-timeline allows undoing step 2's unretired draft after a mixed gesture's receipt finishes incomplete", () => {
    const caller = { kind: "human" as const, via: "local" as const };
    const author = workAuthor(caller)!.key;
    const docKey = documentKeySchema.parse("w0-j5-doc");
    const paramKey = bindWork("param-sheet", docKey);
    const settingsKey = bindFile({ home: "firm", path: "Settings/ducts.json" });

    const paramEdits: WorkEdit[] = [
      {
        revision: 1,
        base: 0,
        author,
        record: {
          kind: "apply",
          actor: caller,
          at: 1000,
          press: "gesture-j5",
          label: "Paste parameter and setting",
          changes: [
            {
              path: ["rows", "fan-1", "edit"],
              before: undefined,
              after: { value: 450 },
              created: 1,
            },
          ],
        },
      },
      {
        revision: 2,
        base: 1,
        author: null,
        record: {
          kind: "retire",
          actor: caller,
          at: 2000,
          receipt: "rcpt-j5-incomplete",
          changes: [
            {
              path: ["rows", "fan-1", "edit"],
              before: { value: 450 },
              after: undefined,
            },
          ],
        },
      },
    ];

    const settingsEdits: WorkEdit[] = [
      {
        revision: 1,
        base: 0,
        author,
        record: {
          kind: "apply",
          actor: caller,
          at: 1000,
          press: "gesture-j5",
          label: "Paste parameter and setting",
          changes: [
            {
              path: ["fields", "/designFriction", "edit"],
              before: undefined,
              after: { value: 0.12 },
              created: 1,
            },
          ],
        },
      },
    ];

    const receipt = {
      id: "rcpt-j5-incomplete",
      key: "sheet.apply",
      state: "incomplete",
      caller,
      startedAt: new Date(2000).toISOString(),
      consumes: [
        {
          kind: "work",
          probe: { handle: { key: paramKey, revision: 1 }, paths: [["rows", "fan-1", "edit"]] },
          expected: { rows: { "fan-1": { edit: { value: 450 } } } },
        },
        {
          kind: "work",
          probe: {
            handle: { key: settingsKey, revision: 1 },
            paths: [["fields", "/designFriction", "edit"]],
          },
          expected: { fields: { "/designFriction": { edit: { value: 0.12 } } } },
        },
      ],
      effects: [{ kind: "op-attempt", stepId: "step-1" }],
      retirements: [{ work: paramKey, paths: [["rows", "fan-1", "edit"]] }],
      boundRetirement: {
        cells: [
          { work: paramKey, path: ["rows", "fan-1", "edit"] },
          { work: settingsKey, path: ["fields", "/designFriction", "edit"] },
        ],
      },
    } as unknown as ActionReceipt;

    const timeline = projectWorks(
      [
        { key: paramKey, revision: 2, doc: { rows: {} }, edits: paramEdits },
        {
          key: settingsKey,
          revision: 1,
          doc: { fields: { "/designFriction": { edit: { value: 0.12 } } } },
          edits: settingsEdits,
        },
      ],
      [receipt],
      author,
    );

    expect(timeline.undo).not.toBeNull();
    expect(timeline.undo?.refusal).toBeNull();
    expect(timeline.undo?.plan).toEqual([{ key: settingsKey, head: 1, revisions: [1] }]);
  });
});
