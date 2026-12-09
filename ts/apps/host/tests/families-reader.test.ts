import { afterAll, beforeAll, expect, test, vi } from "vite-plus/test";
import { Effect } from "effect";
import { rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { mkdtemp } from "../../../tests/isolated-home/storage.ts";
import { bindWork, familyCellKey, type DocumentKey } from "@pe/host-contracts/agent";
import { tools } from "@pe/mcps/product-actions";
import { memoryLanding, RouteWorkspace } from "@pe/runtime";
import { STALE_READ } from "../src/document-marks.ts";
import { familiesRecorded } from "./families-recorded.fixture.ts";
import {
  captureStore,
  detachedBridge,
  familiesReader,
  sessionView,
  testDocumentMarks,
  testJournal,
} from "./effect-test.ts";
import { crossingOf, ownedSession } from "./callers.ts";
import { familyExecutors } from "../src/family-actions.ts";
import { markDispatched } from "../src/action-dispatch.ts";
import { recordBridgeWireReply } from "./bridge-wire-fixture.ts";
import { commandResources } from "../src/command-reads.ts";
import { sdkSessions } from "./native-receipt-fixture.ts";
import { installFakeSdkCli } from "./sdk-cli-fixture.ts";

let releaseFakeSdk: (() => void) | undefined;
beforeAll(async () => {
  releaseFakeSdk = await installFakeSdkCli(sdkSessions);
});
afterAll(() => {
  releaseFakeSdk?.();
});
import {
  fixtureDocumentKey,
  fixtureFence,
} from "../../../packages/host-contracts/tests/agent/document-fixture.ts";
import type { HostBridgeEvent } from "@pe/host-internal/bridge";

test("recorded Families read traverses the real action declaration, enriches the actual cached records and publishes Work", async () => {
  const f = await familiesRecorded();
  const id = crypto.randomUUID();
  try {
    const response = await f.read(id);
    expect(response.status, await response.clone().text()).toBeLessThan(400);
    const result = await f.native.journal.wait(id);
    expect(result, JSON.stringify(result)).toMatchObject({ state: "succeeded" });
    if (result.state !== "succeeded") throw Error(JSON.stringify(result));
    expect(f.native.calls.map((call) => call.key)).toEqual([
      "revit.matrix.loaded-families",
      "revit.matrix.loaded-families",
    ]);
    expect(f.native.calls[0]).toMatchObject({
      action: "families.read",
      input: { phase: "Prepare" },
    });
    expect((await f.workspace.read(f.key, "families"))!.revision).toBe(2);
    expect(await f.captures.latestFamilies(f.key)).toMatchObject({ id: (result.result as any).id });
  } finally {
    await f.close();
  }
});

test("real Families cancellation owns the exact read and late recorded success cannot publish it", async () => {
  const f = await familiesRecorded();
  const id = crypto.randomUUID();
  f.hold();
  try {
    expect((await f.read(id)).status).toBeLessThan(400);
    await vi.waitFor(() =>
      expect(f.native.calls.map((call) => call.key)).toEqual(["revit.matrix.loaded-families"]),
    );
    const response = await f.post({
      id: "cancel",
      key: "families.cancel-read",
      target: { kind: "document", key: f.socket.target.key, fence: f.socket.target.fence },
      input: { readId: id },
    });
    expect(response.status).toBeLessThan(400);
    f.release();
    expect(await f.native.journal.wait("cancel")).toMatchObject({
      state: "succeeded",
      result: { cancelled: true },
    });
    expect((await f.native.journal.wait(id)).state).toBe("failed");
    expect(await f.captures.latestFamilies(f.key)).toBeNull();
    expect((await f.workspace.read(f.key, "families"))!.revision).toBe(1);
  } finally {
    await f.close();
  }
});

async function makeReadToPlanHarness() {
  const dir = await mkdtemp(join(tmpdir(), "pe-families-read-plan-"));
  const docKey = fixtureDocumentKey("C:/models/probehvac.rvt");
  const otherDocKey = fixtureDocumentKey("C:/models/other.rvt");
  const fence = fixtureFence({ openId: "proj-open-1" });
  const listeners = new Set<(event: HostBridgeEvent) => void>();
  const emit = (event: HostBridgeEvent) => {
    for (const listener of listeners) listener(event);
  };
  const calls: { key: string; input: unknown; requestId?: string }[] = [];
  /** A Work write the test lands while the read's native Prepare is in flight. */
  let duringRead: (() => Promise<void>) | undefined;
  /** A Work write landed after the journal's last consume check, at the read's takenAt publish. */
  let atPublish: (() => Promise<void>) | undefined;
  let readFinished = false;
  const familyRecord = {
    familyId: 1537998,
    familyUniqueId: "u-hru-1",
    familyName: "HeatRecoveryUnit",
    categoryName: "Mechanical Equipment",
    placedInstanceCount: 1,
    typeNames: ["Heat Recovery Unit (HRU)"],
    parameters: [],
    issues: [],
    isPartial: false,
  };
  const bridge = detachedBridge({
    list: Effect.succeed([
      sessionView({
        sessionId: "S1",
        connected: true,
        ...ownedSession,
        processId: 42,
        processStartUtcUnixMs: 1000,
        state: {
          openDocuments: [
            {
              openId: fence.openId,
              key: docKey,
              title: "ProbeHVAC",
              isActive: true,
              isFamilyDocument: false,
              projectHome: null,
              fence,
            },
          ],
        },
      }),
    ]),
    subscribe: (listener: (event: HostBridgeEvent) => void) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    invoke: (
      key: string,
      input: unknown,
      _act: unknown,
      _session: unknown,
      _selection: unknown,
      requestId?: string,
    ) => {
      calls.push({ key, input, ...(requestId === undefined ? {} : { requestId }) });
      const target = { documentKey: docKey, ranOn: "S1" };
      if (key === "revit.matrix.loaded-families") {
        const req = input as { phase?: string; includeTempPlacement?: boolean };
        if (req.phase === "Prepare") {
          return Effect.promise(async () => {
            await duringRead?.();
            return {
              requestId: "req-prepare",
              target,
              value: {
                source: {
                  version: "v1",
                  revitVersion: "2026",
                  families: [
                    {
                      familyId: familyRecord.familyId,
                      familyUniqueId: familyRecord.familyUniqueId,
                      familyName: familyRecord.familyName,
                      typeCount: 1,
                      placedInstanceCount: 1,
                    },
                  ],
                },
                families: [familyRecord],
                issues: [],
                page: { totalCount: 1, returnedCount: 1, isTruncated: false },
              },
            };
          });
        }
        // Reproduce live Revit 2026 + SDK beta.241: includeTempPlacement opens a rolled-back
        // DocumentSandbox transaction, which still increments ChangeRevision and emits
        // DocumentChanged asynchronously on Revit's next OnIdling.
        if (req.includeTempPlacement) {
          queueMicrotask(() =>
            emit({
              sessionId: "S1",
              kind: "event",
              eventName: "document-changed",
              changedDocuments: [docKey],
            }),
          );
        }
        readFinished = true;
        return Effect.succeed({
          requestId: "req-final",
          target,
          value: {
            families: [familyRecord],
            issues: [],
            page: { totalCount: 1, returnedCount: 1, isTruncated: false },
          },
        });
      }
      if (key === "settings.schema") {
        return Effect.succeed({
          requestId: "req-schema",
          target,
          value: { schemaJson: JSON.stringify({ type: "object" }) },
        });
      }
      if (key === "settings.validate") {
        return Effect.succeed({
          requestId: "req-validate",
          target,
          value: { isValid: true, issues: [] },
        });
      }
      if (key === "revit.catalog.loaded-families") {
        return Effect.promise(async () => {
          if (requestId) {
            await markDispatched(requestId, "bridge");
            await recordBridgeWireReply(requestId, key, { touched: { kind: "none" } });
          }
          return {
            requestId: requestId ?? "req-catalog",
            target,
            value: {
              families: [
                {
                  familyId: familyRecord.familyId,
                  familyUniqueId: familyRecord.familyUniqueId,
                  familyName: familyRecord.familyName,
                  categoryName: familyRecord.categoryName,
                  placedInstanceCount: 1,
                  types: [{ typeId: 1365172, typeName: "Heat Recovery Unit (HRU)" }],
                },
              ],
              summary: { truncated: false },
              page: { totalCount: 1, returnedCount: 1, isTruncated: false },
            },
          };
        });
      }
      if (key === "families.plan") {
        return Effect.promise(async () => {
          if (requestId) {
            await markDispatched(requestId, "bridge");
            await recordBridgeWireReply(requestId, key, { touched: { kind: "none" } });
          }
          return {
            requestId: requestId ?? "req-plan",
            target,
            value: {
              diagnostics: [],
              families: [
                {
                  familyId: familyRecord.familyId,
                  familyName: familyRecord.familyName,
                  planHash: "plan-hash-501",
                  changes: [
                    {
                      section: "types",
                      key: "Heat Recovery Unit (HRU).Air Flow",
                      kind: "Update",
                      before: "500 CFM",
                      after: "501 CFM",
                    },
                  ],
                  runEffects: [],
                  refusals: [],
                  warnings: [],
                },
              ],
            },
          };
        });
      }
      return Effect.fail(new Error(`Unexpected bridge call: ${key}`));
    },
  } as never);

  const marks = testDocumentMarks(bridge);
  const reader = await familiesReader();
  const captures = captureStore(join(dir, "captures"));
  let workState: unknown;
  const workspace = new RouteWorkspace({
    publicationActor: () => ({ kind: "human", via: "local" }),
    registrations: [{ spec: tools.families.work }],
    store: {
      ...memoryLanding(),
      moveState: async () => {
        throw new Error("Unexpected Work move");
      },
      getState: async () => workState,
      setState: async ({ value }) => {
        workState = structuredClone(value);
      },
    },
  });
  // The journal's consume check and the read's own publish check both view Work; only the read's
  // comes from family-actions, so the write lands past the journal and before the takenAt publish.
  const viewUncaptured = workspace.viewUncaptured.bind(workspace);
  workspace.viewUncaptured = async (scope, route) => {
    const write = atPublish;
    if (write && readFinished && new Error().stack?.includes("family-actions")) {
      atPublish = undefined;
      await write();
    }
    return viewUncaptured(scope, route);
  };
  const workKeyVal = bindWork("families", docKey);
  await workspace.publish(
    workKeyVal,
    "families",
    [
      {
        path: ["scope"],
        value: {
          edit: {
            value: {
              categoryNames: ["Mechanical Equipment"],
              familyNames: ["HeatRecoveryUnit"],
              placementScope: "AllLoaded",
            },
            at: new Date().toISOString(),
            base: 0,
            by: "human",
          },
        },
      },
    ],
    0,
  );

  const journal = testJournal();
  const executors = familyExecutors(captures, bridge, {
    workspace,
    marks,
    families: reader,
  });
  journal.bindCommands({
    ...commandResources(
      bridge,
      { workspace, marks },
      async (id) => (await journal.list(undefined, id))[0],
    ),
    resolve: (key) => {
      if (!Object.hasOwn(executors, key)) throw new Error(`Unknown command: ${key}`);
      return executors[key as keyof typeof executors];
    },
  });
  const runAction = async (
    id: string,
    key: "families.read" | "families.plan" | "families.apply",
    input: Record<string, unknown>,
    targetDoc: DocumentKey = docKey,
    targetFence = fence,
  ) => {
    await journal.invoke(
      {
        id,
        key,
        target: { kind: "document", key: targetDoc, fence: targetFence },
        input,
      },
      { caller: crossingOf().caller, basis: null },
    );
    return journal.wait(id);
  };

  return {
    docKey,
    otherDocKey,
    fence,
    workKeyVal,
    workspace,
    calls,
    emitChanged: async (key: DocumentKey = docKey) => {
      emit({
        sessionId: "S1",
        kind: "event",
        eventName: "document-changed",
        changedDocuments: [key],
      });
      await marks.settled!();
    },
    setDuringRead: (write: (() => Promise<void>) | undefined) => {
      duringRead = write;
    },
    setAtPublish: (write: () => Promise<void>) => {
      atPublish = write;
    },
    stageScope: async (familyNames: string[]) => {
      const current = (await workspace.read(workKeyVal, "families"))!;
      await workspace.publish(
        workKeyVal,
        "families",
        [
          {
            path: ["scope"],
            value: {
              edit: {
                value: {
                  categoryNames: ["Mechanical Equipment"],
                  familyNames,
                  placementScope: "AllLoaded",
                },
                at: new Date().toISOString(),
                base: current.revision,
                by: "human",
              },
            },
          },
        ],
        current.revision,
      );
    },
    stageAirFlow: async () => {
      const current = (await workspace.read(workKeyVal, "families"))!;
      const cell = familyCellKey({
        familyName: "HeatRecoveryUnit",
        typeName: "Heat Recovery Unit (HRU)",
        parameter: "Air Flow",
      });
      await workspace.publish(
        workKeyVal,
        "families",
        [
          {
            path: ["cells", cell],
            value: {
              edit: {
                value: {
                  value: "501",
                  unit: "CFM",
                  display: "501 CFM",
                  storageType: "Double",
                },
                at: new Date().toISOString(),
                base: current.revision,
                by: "human",
              },
            },
          },
        ],
        current.revision,
      );
    },
    runRead: async (id = crypto.randomUUID()) => {
      const current = (await workspace.read(workKeyVal, "families"))!;
      return runAction(id, "families.read", {
        work: { key: workKeyVal, revision: current.revision },
        readId: id,
      });
    },
    runPlan: async (
      id = crypto.randomUUID(),
      targetDoc: DocumentKey = docKey,
      targetFence = fence,
    ) => {
      const current = (await workspace.read(workKeyVal, "families"))!;
      return runAction(
        id,
        "families.plan",
        { work: { key: workKeyVal, revision: current.revision } },
        targetDoc,
        targetFence,
      );
    },
    runApply: async (id = crypto.randomUUID()) => {
      const current = (await workspace.read(workKeyVal, "families"))!;
      return runAction(id, "families.apply", {
        work: { key: workKeyVal, revision: current.revision },
      });
    },
    close: () => rm(dir, { recursive: true, force: true }),
  };
}

test("scoped Families read does not self-invalidate via temp placement and seals a matching plan", async () => {
  const h = await makeReadToPlanHarness();
  try {
    const read = await h.runRead();
    expect(read, JSON.stringify(read)).toMatchObject({ state: "succeeded" });
    // Wait a tick so any microtask document-changed emitted by temp placement settles into marks.
    await new Promise((resolve) => setTimeout(resolve, 10));
    await h.stageAirFlow();

    const plan = await h.runPlan();
    expect(plan, JSON.stringify(plan)).toMatchObject({ state: "succeeded" });
    expect(h.calls.some((c) => c.key === "families.plan")).toBe(true);
  } finally {
    await h.close();
  }
});

// Live Revit 2026 + SDK beta.242 (one-surface-20261208): the preview's prepare-time catalog read
// carried a hand-minted `<actionId>:prepare:<digest>` wire id. The SDK refuses any id that is not a
// file-name-safe receipt name (`:` on Windows), so `plan Apply families` never reached Revit.
test("Apply's prepare-time plan reads dispatch with a receipt-safe native request id", async () => {
  const h = await makeReadToPlanHarness();
  try {
    expect(await h.runRead()).toMatchObject({ state: "succeeded" });
    await new Promise((resolve) => setTimeout(resolve, 10));
    await h.stageAirFlow();
    await h.runApply();
    const prepared = h.calls.filter(
      (c) => c.key === "revit.catalog.loaded-families" || c.key === "families.plan",
    );
    expect(prepared.map((c) => c.key)).toEqual(["revit.catalog.loaded-families", "families.plan"]);
    for (const call of prepared)
      if (call.requestId !== undefined)
        expect(call.requestId).toMatch(
          /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/,
        );
  } finally {
    await h.close();
  }
});

test("a cell staged while a Families read runs keeps the read current and plannable", async () => {
  const h = await makeReadToPlanHarness();
  try {
    // Live 2026-12-08: Air Flow staged 1 s into the read (r9 -> r10) orphaned the capture.
    h.setDuringRead(h.stageAirFlow);
    const read = await h.runRead();
    expect(read, JSON.stringify(read)).toMatchObject({ state: "succeeded" });
    h.setDuringRead(undefined);
    const plan = await h.runPlan();
    expect(plan, JSON.stringify(plan)).toMatchObject({ state: "succeeded" });
  } finally {
    await h.close();
  }
});

test("a scope staged after the journal's check still keeps the read's takenAt out of Work", async () => {
  const h = await makeReadToPlanHarness();
  try {
    const before = (await h.workspace.read(h.workKeyVal, "families"))!;
    h.setAtPublish(() => h.stageScope([]));
    const read = await h.runRead();
    expect(read, JSON.stringify(read)).toMatchObject({
      state: "failed",
      error: expect.stringContaining("Families Work changed during the read"),
    });
    const after = (await h.workspace.read(h.workKeyVal, "families"))!;
    expect(after.revision).toBe(before.revision + 1);
    expect((after.doc as { takenAt?: unknown }).takenAt).toEqual(
      (before.doc as { takenAt?: unknown }).takenAt,
    );
    expect((after.doc as { scope: { edit: { value: unknown } } }).scope.edit.value).toMatchObject({
      familyNames: [],
    });
  } finally {
    await h.close();
  }
});

test("a scope staged while a Families read runs still refuses that read", async () => {
  const h = await makeReadToPlanHarness();
  try {
    h.setDuringRead(() => h.stageScope([]));
    const read = await h.runRead();
    // The journal refuses the scope it consumed before the read can publish its capture.
    expect(read, JSON.stringify(read)).toMatchObject({
      state: "failed",
      status: 409,
      error: "Consumed input changed",
    });
  } finally {
    await h.close();
  }
});

test("genuinely stale document-changed after a Families read still refuses planning", async () => {
  const h = await makeReadToPlanHarness();
  try {
    const read = await h.runRead();
    expect(read, JSON.stringify(read)).toMatchObject({ state: "succeeded" });
    await h.stageAirFlow();
    // Simulate a real Revit edit after the read completed.
    await new Promise((resolve) => setTimeout(resolve, 5));
    await h.emitChanged(h.docKey);

    const plan = await h.runPlan();
    expect(plan).toMatchObject({
      state: "failed",
      status: 409,
      notDispatched: true,
      error: STALE_READ,
    });
    expect(h.calls.some((c) => c.key === "families.plan")).toBe(false);
  } finally {
    await h.close();
  }
});

test("cross-document target cannot plan against another document's Families read", async () => {
  const h = await makeReadToPlanHarness();
  try {
    const read = await h.runRead();
    expect(read, JSON.stringify(read)).toMatchObject({ state: "succeeded" });
    await h.stageAirFlow();

    const plan = await h.runPlan(
      crypto.randomUUID(),
      h.otherDocKey,
      fixtureFence({ openId: "other-open" }),
    );
    expect(plan).toMatchObject({
      state: "failed",
      notDispatched: true,
    });
    expect(h.calls.some((c) => c.key === "families.plan")).toBe(false);
  } finally {
    await h.close();
  }
});
