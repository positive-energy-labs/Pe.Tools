import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Effect } from "effect";
import { afterAll, afterEach, beforeAll, expect, test } from "vite-plus/test";
import {
  SCHEDULE_BATCH_SCHEMA,
  SCHEDULE_PROFILE_SCHEMA,
  scheduleApplyResultSchema,
  scheduleCaptureResultSchema,
  memberWork,
  settingsRouteState,
  type ActionReceipt,
  type PodMember,
} from "@pe/host-contracts/agent";
import type { HostBridgeEvent } from "@pe/host-internal/bridge";
import { nativeRequestSchema } from "@pe/host-contracts/decoders";
import type { ScheduleApply } from "@pe/host-contracts/generated";
import { commandLeafRefusal } from "../src/bridge.ts";
import { bindCommandRuntime } from "../src/command-registry.ts";
import { markDispatched } from "../src/action-dispatch.ts";
import { recordBridgeWireReply } from "./bridge-wire-fixture.ts";
import { crossingOf, ownedSession } from "./callers.ts";
import {
  detachedBridge,
  sessionView,
  testDocumentMarks,
  testJournal,
  testOffer,
} from "./effect-test.ts";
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

const tempDirs: string[] = [];
afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await rm(dir, { recursive: true, force: true });
  }
});

async function makeTempPod(members: Record<string, unknown>) {
  const root = await mkdtemp(join(tmpdir(), "pe-pods-actions-"));
  tempDirs.push(root);
  const podId = "test-pod";
  const podDir = join(root, podId);
  await mkdir(podDir, { recursive: true });
  await writeFile(
    join(podDir, "pod.json"),
    JSON.stringify({ id: podId, name: "Test Pod", version: "1.0.0" }, null, 2),
  );
  for (const [relPath, content] of Object.entries(members)) {
    const full = join(podDir, relPath);
    await mkdir(join(full, ".."), { recursive: true });
    await writeFile(full, typeof content === "string" ? content : JSON.stringify(content, null, 2));
  }
  return { root, podId, podDir };
}

function makeBridge(
  docKey: ReturnType<typeof fixtureDocumentKey>,
  invoke: (
    key: string,
    input: unknown,
    documentChanged: () => void,
  ) => Effect.Effect<{ value: unknown; requestId: string }, unknown>,
  podDir?: string,
) {
  const fence = fixtureFence({ openId: "proj-1" });
  const target = { documentKey: docKey, ranOn: "S1" };
  const listeners = new Set<(event: HostBridgeEvent) => void>();
  const documentChanged = () => {
    for (const listener of listeners)
      listener({
        kind: "event",
        sessionId: "S1",
        eventName: "document-changed",
        changedDocuments: [docKey],
      });
  };
  const bridge = detachedBridge({
    subscribe: (listener: (event: HostBridgeEvent) => void) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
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
              title: "Project.rvt",
              isActive: true,
              isFamilyDocument: false,
              projectHome: null,
              fence,
            },
          ],
        },
      }),
    ]),
    invoke: (
      key: string,
      input: unknown,
      _act: unknown,
      _session: unknown,
      _selection: unknown,
      requestId?: string,
    ) => {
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
      if (key === "pod.member.compose" && podDir) {
        const req = input as { path: string; content?: string };
        return Effect.promise(async () => {
          const text = req.content ?? (await readFile(join(podDir, req.path), "utf8"));
          return {
            requestId: "req-compose",
            target,
            value: {
              composed: text,
              diagnostics: [],
              dependencies: [],
              schemaValidation: "passed",
              semanticValidation: "passed",
            },
          };
        });
      }
      return Effect.gen(function* () {
        if (requestId) yield* Effect.promise(() => markDispatched(requestId, "bridge"));
        const res = yield* invoke(key, input, documentChanged);
        if (requestId)
          yield* Effect.promise(() =>
            recordBridgeWireReply(requestId, key, {
              result: res.value,
              touched:
                key === "schedule.apply"
                  ? {
                      kind: "wrote",
                      transactions: ["schedule.apply"],
                      added: 1,
                      modified: 0,
                      deleted: 0,
                    }
                  : { kind: "none" },
            }),
          );
        return { ...res, target };
      });
    },
  } as never);
  return { bridge, fence, documentChanged };
}

const sha = "a".repeat(64);
/**
 * The /pods request boundary as the web sends it: the Work handle (plus `readWorks` on plan and
 * apply), admitted by the real journal and command registry, so the Work boundary derives the input.
 */
function podsHost(
  root: string,
  bridge: ReturnType<typeof makeBridge>["bridge"],
  docKey: ReturnType<typeof fixtureDocumentKey>,
  fence: ReturnType<typeof fixtureFence>,
  ref: PodMember,
  stage: Record<string, unknown> = {},
) {
  const doc = settingsRouteState.schema.parse({
    basis: { member: ref, rawContent: "{}", sha256: sha },
    writeIntent: Object.fromEntries(
      Object.entries(stage).map(([key, value]) => [key, { edit: { by: "human", value } }]),
    ),
  });
  const view = async () => ({ doc, revision: 3 });
  const journal = testJournal();
  bindCommandRuntime(
    journal,
    bridge,
    testOffer(),
    {
      podsRoot: root,
      marks: testDocumentMarks(bridge),
      workReads: () => ({ read: view, view }),
      workspace: { publish: () => Promise.reject(Error("unused")) },
    } as never,
    () => Effect.fail(Error("unused")),
  );
  const work = {
    key: { route: "pods", target: null, work: memberWork(ref), binding: "workspace" },
    revision: 3,
  };
  const target = { kind: "document" as const, key: docKey, fence, session: "S1" };
  return async (label: string, key: string, input: Record<string, unknown>) => {
    const id = `${label}:${crypto.randomUUID()}`;
    await journal.invoke({ id, key, target, input: { work, ...input } }, crossingOf());
    const receipt = await journal.wait(id);
    expect(receipt.target).toEqual(target);
    return receipt;
  };
}
/** A succeeded receipt's result; any other state fails the test with the receipt's own words. */
const resultOf = (receipt: ActionReceipt) => {
  if (receipt.state !== "succeeded")
    throw Error(`${receipt.key} ${receipt.state}: ${"error" in receipt ? receipt.error : ""}`);
  return receipt.result;
};
/** Plan then apply, as the /pods Run button does: both send the sealed Work, never the member. */
async function planThenApply(send: ReturnType<typeof podsHost>) {
  const plan = await send("plan", "schedule.apply.preview", { readWorks: {} });
  expect(resultOf(plan)).toMatchObject({ previewOnly: true });
  return send("apply", "schedule.apply", { readWorks: {} });
}

test("raw internal leaf schedule.apply is refused without owning command", () => {
  expect(commandLeafRefusal("schedule.apply", undefined)).toContain(
    "does not declare Internal leaf 'schedule.apply'",
  );
  expect(commandLeafRefusal("schedule.apply", "schedule.apply")).toBeNull();
});

test("/pods single schedule plan seals the Work's member and applies its native request", async () => {
  const ref: PodMember = { pod: "test-pod", path: "settings/schedules/a.json" };
  const { root, podDir } = await makeTempPod({
    [ref.path]: { $schema: SCHEDULE_PROFILE_SCHEMA, Name: "Sched A" },
  });
  const docKey = fixtureDocumentKey("proj-single");
  const natives: string[] = [];
  const { bridge, fence } = makeBridge(
    docKey,
    (key, input, documentChanged) => {
      const { specJson } = nativeRequestSchema("schedule.apply").parse(input);
      if (specJson == null) throw new Error("Expected one schedule spec");
      natives.push(`${key}:${JSON.parse(specJson).Name}`);
      documentChanged();
      return Effect.succeed({
        requestId: "req-a",
        value: {
          scheduleId: 7,
          scheduleName: "Sched A",
          appliedFieldCount: 3,
          skipped: [],
          warnings: [],
        },
      });
    },
    podDir,
  );
  const send = podsHost(root, bridge, docKey, fence, ref);
  const plan = await send("plan", "schedule.apply.preview", { readWorks: {} });
  expect(resultOf(plan)).toMatchObject({
    previewOnly: true,
    authoredIntent: { member: ref },
    seal: { work: { handle: { revision: 3 } } },
  });
  expect(natives).toEqual([]);
  const applied = await send("apply", "schedule.apply", { readWorks: {} });
  expect(natives).toEqual(["schedule.apply:Sched A"]);
  expect(scheduleApplyResultSchema.parse(resultOf(applied))).toMatchObject({
    batch: false,
    member: ref,
    executionContext: { key: docKey, fence },
    members: [{ path: ref.path, success: true, scheduleId: 7 }],
  });
});

async function scheduleBatch(middle: "applied" | "failed" | "uncertain" = "applied") {
  const batch: PodMember = { pod: "test-pod", path: "settings/batch/all.json" };
  const { root, podDir } = await makeTempPod({
    "settings/schedules/a.json": { $schema: SCHEDULE_PROFILE_SCHEMA, Name: "Sched A" },
    "settings/schedules/b.json": { $schema: SCHEDULE_PROFILE_SCHEMA, Name: "Sched B" },
    "settings/schedules/c.json": { $schema: SCHEDULE_PROFILE_SCHEMA, Name: "Sched C" },
    [batch.path]: {
      $schema: SCHEDULE_BATCH_SCHEMA,
      ScheduleFiles: [
        "schedules/a.json",
        "schedules\\b.json",
        ...(middle === "applied" ? [] : ["schedules/c.json"]),
      ],
    },
  });
  const docKey = fixtureDocumentKey("proj-batch");
  const created: string[] = [];
  const natives: string[] = [];
  const { bridge, fence, documentChanged } = makeBridge(
    docKey,
    (key, input, memberCommitted) =>
      Effect.sync(() => {
        natives.push(key);
        const request = nativeRequestSchema("schedule.apply").parse(input);
        expect(input).not.toHaveProperty("specJson");
        if (!request.items) throw new Error("Expected a schedule batch");
        const items = request.items.map(({ specJson }) => {
          const name = (JSON.parse(specJson) as { Name: string }).Name;
          if (middle === "failed" && name === "Sched B")
            return { error: "Missing category for Sched B" };
          if (middle === "uncertain" && name === "Sched C")
            return {
              notRun: true,
              error: "Not run: a previous member's commit could not be confirmed",
            };
          created.push(name);
          memberCommitted();
          if (middle === "uncertain" && name === "Sched B")
            return { uncertain: true, error: "Receipt could not be read" };
          return {
            applied: {
              scheduleId: created.length,
              scheduleName: name,
              appliedFieldCount: 2,
              skipped: [],
              warnings: [],
              receiptPath: `/runs/${name}/receipt.json`,
            },
          };
        });
        return { requestId: "req-batch", value: { items } satisfies ScheduleApply.Res.Response };
      }),
    podDir,
  );
  return {
    batch,
    created,
    natives,
    documentChanged,
    send: podsHost(root, bridge, docKey, fence, batch),
  };
}

test("/pods creates both schedules in one native dispatch even as commits move the document mark", async () => {
  const { batch, created, natives, send } = await scheduleBatch();
  const result = scheduleApplyResultSchema.parse(resultOf(await planThenApply(send)));
  expect(natives).toEqual(["schedule.apply"]);
  expect(created).toEqual(["Sched A", "Sched B"]);
  expect(result).toMatchObject({
    batch: true,
    member: batch,
    succeeded: 2,
    failed: 0,
    members: [
      {
        path: "settings/schedules/a.json",
        success: true,
        scheduleId: 1,
        receiptPath: "/runs/Sched A/receipt.json",
      },
      {
        path: "settings/schedules/b.json",
        success: true,
        scheduleId: 2,
        receiptPath: "/runs/Sched B/receipt.json",
      },
    ],
  });
});

test("/pods keeps the successful members and their receipts through a batch member failure", async () => {
  const { batch, created, natives, send } = await scheduleBatch("failed");
  const applied = await planThenApply(send);
  const result = scheduleApplyResultSchema.parse(resultOf(applied));
  expect(result.members.map((m) => [m.path, m.success, m.scheduleName ?? m.error])).toEqual([
    ["settings/schedules/a.json", true, "Sched A"],
    ["settings/schedules/b.json", false, "Missing category for Sched B"],
    ["settings/schedules/c.json", true, "Sched C"],
  ]);
  expect(natives).toEqual(["schedule.apply"]);
  expect(created).toEqual(["Sched A", "Sched C"]);
  expect(result).toMatchObject({ batch: true, member: batch, succeeded: 2, failed: 1 });
});

test("/pods reports applied, uncertain and not-run members without counting them as failures", async () => {
  const { batch, created, natives, send } = await scheduleBatch("uncertain");
  const result = scheduleApplyResultSchema.parse(resultOf(await planThenApply(send)));
  expect(natives).toEqual(["schedule.apply"]);
  expect(created).toEqual(["Sched A", "Sched B"]);
  expect(result).toMatchObject({
    batch: true,
    member: batch,
    succeeded: 1,
    failed: 0,
    uncertain: 1,
    notRun: 1,
    members: [
      {
        path: "settings/schedules/a.json",
        success: true,
        scheduleId: 1,
        receiptPath: "/runs/Sched A/receipt.json",
      },
      {
        path: "settings/schedules/b.json",
        success: false,
        uncertain: true,
        error: "Receipt could not be read",
      },
      {
        path: "settings/schedules/c.json",
        success: false,
        notRun: true,
        error: "Not run: a previous member's commit could not be confirmed",
      },
    ],
  });
});

test("/pods refuses the whole schedule batch before dispatch when an edit lands after planning", async () => {
  const { created, natives, documentChanged, send } = await scheduleBatch();
  const plan = await send("plan", "schedule.apply.preview", { readWorks: {} });
  expect(resultOf(plan)).toMatchObject({ previewOnly: true });
  documentChanged();
  const applied = await send("apply", "schedule.apply", { readWorks: {} });
  expect(applied).toMatchObject({ state: "failed", notDispatched: true, status: 409, steps: [] });
  expect(applied.state === "failed" && applied.error).toContain("Plan changed (documentMark)");
  expect(natives).toEqual([]);
  expect(created).toEqual([]);
});

test("/pods plan refuses before sealing when the Work's member is unreadable", async () => {
  const { root, podDir } = await makeTempPod({});
  const docKey = fixtureDocumentKey("proj-none");
  const { bridge, fence } = makeBridge(docKey, () => Effect.die("no native call"), podDir);
  const ref: PodMember = { pod: "test-pod", path: "settings/schedules/a.json" };
  const send = podsHost(root, bridge, docKey, fence, ref, {
    "schedule.apply": { member: { pod: "test-pod", path: "settings/schedules/missing.json" } },
  });
  const plan = await send("plan", "schedule.apply.preview", { readWorks: {} });
  expect(plan).toMatchObject({ state: "failed", notDispatched: true });
  expect(plan.state === "failed" && plan.error).toContain("Could not read test-pod:");
});

test("/pods capture files the captured schedule into the Pod and returns its member", async () => {
  const { root, podId, podDir } = await makeTempPod({});
  const docKey = fixtureDocumentKey("proj-capture");
  const specJson = JSON.stringify({ $schema: SCHEDULE_PROFILE_SCHEMA, Name: "HRU" }, null, 2);
  const natives: unknown[] = [];
  const { bridge, fence } = makeBridge(docKey, (key, input) => {
    natives.push([key, input]);
    return Effect.succeed({ requestId: "req-cap", value: { scheduleName: "HRU", specJson } });
  });
  const path = "settings/schedules/hru.json";
  const send = podsHost(
    root,
    bridge,
    docKey,
    fence,
    { pod: podId, path: "settings/batch/HVAC.json" },
    {
      "schedule.capture": { pod: podId, scheduleId: 1488968, path },
    },
  );
  const captured = await send("capture", "schedule.capture", {});
  const result = scheduleCaptureResultSchema.parse(resultOf(captured));
  expect(natives).toEqual([["schedule.capture", { scheduleId: 1488968 }]]);
  expect(result).toMatchObject({
    executionContext: { key: docKey, fence },
    scheduleName: "HRU",
    member: { pod: podId, path },
  });
  expect(await readFile(join(podDir, path), "utf8")).toBe(specJson);
});

test("/pods capture refuses a member collision with 409 and leaves the member (WB1-2)", async () => {
  const existing = "settings/schedules/existing.json";
  const { root, podId, podDir } = await makeTempPod({
    [existing]: { $schema: SCHEDULE_PROFILE_SCHEMA, Name: "Existing" },
  });
  const before = await readFile(join(podDir, existing), "utf8");
  const docKey = fixtureDocumentKey("proj-capture-409");
  const { bridge, fence } = makeBridge(docKey, () =>
    Effect.succeed({
      requestId: "req-cap-409",
      value: { scheduleName: "HRU", specJson: JSON.stringify({ Name: "HRU" }) },
    }),
  );
  const send = podsHost(
    root,
    bridge,
    docKey,
    fence,
    { pod: podId, path: existing },
    {
      "schedule.capture": { pod: podId, scheduleId: 555, path: existing },
    },
  );
  // schedule.capture reports touched: none (read-only metadata op), so when the file step refuses
  // with 409, no model or file mutation occurred: the journal keeps the step and settles failed 409.
  const collision = await send("capture", "schedule.capture", {});
  expect(collision).toMatchObject({
    state: "failed",
    status: 409,
    steps: expect.arrayContaining([
      expect.objectContaining({
        key: "schedule.capture",
        state: "succeeded",
        touched: { kind: "none" },
      }),
    ]),
  });
  expect(await readFile(join(podDir, existing), "utf8")).toBe(before);
});
