import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Effect } from "effect";
import { afterEach, expect, test, vi } from "vite-plus/test";
import {
  FAMILY_MODEL_SCHEMA,
  SCHEDULE_BATCH_SCHEMA,
  SCHEDULE_PROFILE_SCHEMA,
  familyApplySingleResultSchema,
  familyCaptureResultSchema,
  scheduleApplyResultSchema,
  scheduleCaptureResultSchema,
  type PodMember,
} from "@pe/agent-contracts";
import type { ActionExecution } from "@pe/host-internal/action-execution";
import type { CommandContext } from "@pe/host-internal/command-executor";
import { commandLeafRefusal } from "../src/bridge.ts";
import { podsExecutors } from "../src/pods-actions.ts";
import { crossingOf, ownedSession } from "./callers.ts";
import { detachedBridge, sessionView, settle } from "./effect-test.ts";
import { sdkSessions } from "./native-receipt-fixture.ts";
import {
  fixtureDocumentKey,
  fixtureFence,
} from "../../../packages/agent-contracts/tests/document-fixture.ts";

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
  isFamilyDocument: boolean,
  invoke: (
    key: string,
    input: unknown,
  ) => Effect.Effect<{ value: unknown; requestId: string }, unknown>,
  podDir?: string,
) {
  const fence = fixtureFence({ openId: isFamilyDocument ? "fam-1" : "proj-1" });
  const target = { documentKey: docKey, ranOn: "S1" };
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
              title: isFamilyDocument ? "Fan.rfa" : "Project.rvt",
              isActive: true,
              isFamilyDocument,
              projectHome: null,
              fence,
            },
          ],
        },
      }),
    ]),
    invoke: (key: string, input: unknown) => {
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
      return Effect.map(invoke(key, input), (res) => ({ ...res, target }));
    },
  } as never);
  return { bridge, fence };
}

async function runPodCommand(
  executors: ReturnType<typeof podsExecutors>,
  key: keyof ReturnType<typeof podsExecutors>,
  docKey: ReturnType<typeof fixtureDocumentKey>,
  fence: ReturnType<typeof fixtureFence>,
  input: Record<string, unknown>,
) {
  const ctx: CommandContext = {
    caller: crossingOf().caller,
    admission: {
      id: `adm-${key}`,
      key,
      target: { kind: "document", key: docKey, fence, session: "S1" },
      input,
    },
    act: () => ({ key: docKey, fence }),
    basis: null,
    work: {
      read: () => {
        throw Error("unused");
      },
      view: () => {
        throw Error("unused");
      },
      publish: () => {
        throw Error("unused");
      },
    },
    consumed: [],
    selectWork: async () => {
      throw Error("unused");
    },
    read: { receipts: () => [] },
    clock: { now: () => "2026-12-08T00:00:00.000Z" },
    ids: { mint: () => "id-1" },
  };
  const executor = executors[key];
  const bound = await executor.bind(ctx);
  const prepared = await bound.prepare?.();
  const execution: ActionExecution = {
    prepared,
    step: (_kind, _key, _input, execute) => execute("step-1"),
    effect: () => Effect.void,
    publishWork: () => Effect.fail(Error("unused")),
    recorded: () => undefined,
  };
  return settle(executor.run(ctx, execution) as Effect.Effect<unknown, unknown>);
}

test("raw internal leaves schedule.apply and family.apply are refused without owning command", () => {
  expect(commandLeafRefusal("schedule.apply", undefined)).toContain(
    "does not declare Internal leaf 'schedule.apply'",
  );
  expect(commandLeafRefusal("family.apply", undefined)).toContain(
    "does not declare Internal leaf 'family.apply'",
  );
  expect(commandLeafRefusal("schedule.apply", "schedule.apply")).toBeNull();
  expect(commandLeafRefusal("family.apply", "family.apply")).toBeNull();
});

test("schedule.apply batch runs members sequentially and reports per-member receipts", async () => {
  const { root, podId, podDir } = await makeTempPod({
    "settings/schedules/a.json": { $schema: SCHEDULE_PROFILE_SCHEMA, Name: "Sched A" },
    "settings/schedules/b.json": { $schema: SCHEDULE_PROFILE_SCHEMA, Name: "Sched B" },
    "settings/schedules/c.json": { $schema: SCHEDULE_PROFILE_SCHEMA, Name: "Sched C" },
    "settings/batch/all.json": {
      $schema: SCHEDULE_BATCH_SCHEMA,
      ScheduleFiles: ["schedules/a.json", "schedules\\b.json", "schedules/c.json"],
    },
  });
  const docKey = fixtureDocumentKey("proj-batch");
  const events: string[] = [];
  let activeCalls = 0;
  let maxConcurrent = 0;

  const { bridge, fence } = makeBridge(
    docKey,
    false,
    (key, input) => {
      expect(key).toBe("schedule.apply");
      const name = (JSON.parse((input as { specJson: string }).specJson) as { Name: string }).Name;
      return Effect.promise(async () => {
        activeCalls++;
        maxConcurrent = Math.max(maxConcurrent, activeCalls);
        events.push(`start:${name}`);
        await new Promise((resolve) => setTimeout(resolve, 10));
        events.push(`end:${name}`);
        activeCalls--;
        return {
          requestId: `req-${name}`,
          value: {
            scheduleId: events.length * 10,
            scheduleName: name,
            appliedFieldCount: 3,
            skipped: [],
            warnings: [],
            receiptPath: `/runs/${name}/receipt.json`,
          },
        };
      });
    },
    podDir,
  );

  const executors = podsExecutors(bridge, { podsRoot: root, sdk: sdkSessions });
  const batchMember: PodMember = { pod: podId, path: "settings/batch/all.json" };
  const result = scheduleApplyResultSchema.parse(
    await runPodCommand(executors, "schedule.apply", docKey, fence, { member: batchMember }),
  );

  expect(maxConcurrent).toBe(1);
  expect(events).toEqual([
    "start:Sched A",
    "end:Sched A",
    "start:Sched B",
    "end:Sched B",
    "start:Sched C",
    "end:Sched C",
  ]);
  expect(result.batch).toBe(true);
  expect(result.succeeded).toBe(3);
  expect(result.failed).toBe(0);
  expect(result.members.map((m) => [m.path, m.success, m.scheduleName])).toEqual([
    ["settings/schedules/a.json", true, "Sched A"],
    ["settings/schedules/b.json", true, "Sched B"],
    ["settings/schedules/c.json", true, "Sched C"],
  ]);
});

test("schedule.apply batch reports partial failure honestly and continues remaining members", async () => {
  const { root, podId, podDir } = await makeTempPod({
    "settings/schedules/a.json": { $schema: SCHEDULE_PROFILE_SCHEMA, Name: "Sched A" },
    "settings/schedules/b.json": { $schema: SCHEDULE_PROFILE_SCHEMA, Name: "Sched B" },
    "settings/schedules/c.json": { $schema: SCHEDULE_PROFILE_SCHEMA, Name: "Sched C" },
    "settings/batch/partial.json": {
      $schema: SCHEDULE_BATCH_SCHEMA,
      ScheduleFiles: ["schedules/a.json", "schedules/b.json", "schedules/c.json"],
    },
  });
  const docKey = fixtureDocumentKey("proj-partial");
  const { bridge, fence } = makeBridge(
    docKey,
    false,
    (_key, input) => {
      const name = (JSON.parse((input as { specJson: string }).specJson) as { Name: string }).Name;
      if (name === "Sched B") {
        return Effect.fail(new Error("Missing category for Sched B"));
      }
      return Effect.succeed({
        requestId: `req-${name}`,
        value: {
          scheduleId: name === "Sched A" ? 101 : 103,
          scheduleName: name,
          appliedFieldCount: 2,
          skipped: [],
          warnings: [],
          receiptPath: `/runs/${name}/receipt.json`,
        },
      });
    },
    podDir,
  );

  const executors = podsExecutors(bridge, { podsRoot: root, sdk: sdkSessions });
  const result = scheduleApplyResultSchema.parse(
    await runPodCommand(executors, "schedule.apply", docKey, fence, {
      member: { pod: podId, path: "settings/batch/partial.json" },
    }),
  );

  expect(result.batch).toBe(true);
  expect(result.succeeded).toBe(2);
  expect(result.failed).toBe(1);
  expect(result.members[0]).toMatchObject({
    path: "settings/schedules/a.json",
    success: true,
    scheduleName: "Sched A",
  });
  expect(result.members[1]).toMatchObject({
    path: "settings/schedules/b.json",
    success: false,
    error: "Missing category for Sched B",
  });
  expect(result.members[2]).toMatchObject({
    path: "settings/schedules/c.json",
    success: true,
    scheduleName: "Sched C",
  });
});

test("schedule.capture writes the captured spec into the pod and records a run", async () => {
  const { root, podId, podDir } = await makeTempPod({});
  const docKey = fixtureDocumentKey("proj-capture");
  const specJson = JSON.stringify(
    { $schema: SCHEDULE_PROFILE_SCHEMA, Name: "Fan Schedule" },
    null,
    2,
  );
  const { bridge, fence } = makeBridge(docKey, false, (key, input) => {
    expect(key).toBe("schedule.capture");
    expect(input).toEqual({ scheduleId: 555 });
    return Effect.succeed({
      requestId: "req-cap",
      value: { scheduleName: "Fan Schedule", specJson },
    });
  });

  const executors = podsExecutors(bridge, { podsRoot: root, sdk: sdkSessions });
  const result = scheduleCaptureResultSchema.parse(
    await runPodCommand(executors, "schedule.capture", docKey, fence, {
      pod: podId,
      scheduleId: 555,
      path: "settings/schedules/fan-schedule.json",
    }),
  );

  expect(result.scheduleName).toBe("Fan Schedule");
  expect(result.member).toMatchObject({
    pod: podId,
    path: "settings/schedules/fan-schedule.json",
  });
  const written = await readFile(join(podDir, "settings/schedules/fan-schedule.json"), "utf8");
  expect(written).toBe(specJson);
});

test("family.apply plans via family.plan, seals expectedPlanHashes, and calls family.apply", async () => {
  const { root, podId, podDir } = await makeTempPod({
    "settings/family/fan.json": { $schema: FAMILY_MODEL_SCHEMA, family: { name: "Fan" } },
  });
  const docKey = fixtureDocumentKey("fam-apply");
  const calls: { key: string; input: unknown }[] = [];
  const { bridge, fence } = makeBridge(
    docKey,
    true,
    (key, input) => {
      calls.push({ key, input });
      if (key === "family.plan") {
        return Effect.succeed({
          requestId: "req-plan",
          value: {
            diagnostics: [],
            families: [
              {
                familyId: 777,
                familyName: "Fan",
                planHash: "hash-abc",
                changes: [],
                runEffects: [],
                refusals: [],
                warnings: [],
              },
            ],
          },
        });
      }
      return Effect.succeed({
        requestId: "req-apply",
        value: {
          diagnostics: [],
          receiptPath: "/runs/fam/receipt.json",
          reason: null,
          receipts: [
            {
              familyId: 777,
              familyName: "Fan",
              success: true,
              converged: true,
              residue: [],
              errors: [],
            },
          ],
        },
      });
    },
    podDir,
  );

  const executors = podsExecutors(bridge, { podsRoot: root, sdk: sdkSessions });
  const result = familyApplySingleResultSchema.parse(
    await runPodCommand(executors, "family.apply", docKey, fence, {
      member: { pod: podId, path: "settings/family/fan.json" },
    }),
  );

  expect(calls.map((c) => c.key)).toEqual(["family.plan", "family.apply"]);
  expect(
    (calls[1]!.input as { expectedPlanHashes: Record<string, string> }).expectedPlanHashes,
  ).toEqual({
    "777": "hash-abc",
  });
  expect(result.native.receipts[0]?.converged).toBe(true);
});

test("family.capture strips unmodeled, adds $schema, and writes member into pod", async () => {
  const { root, podId, podDir } = await makeTempPod({});
  const docKey = fixtureDocumentKey("fam-cap");
  const invoke = vi.fn(() =>
    Effect.succeed({
      requestId: "req-fcap",
      value: {
        observedAt: "2026-12-08T00:00:00Z",
        familyName: "Exhaust Fan",
        modelJson: JSON.stringify({
          family: { name: "Exhaust Fan" },
          unmodeled: [{ kind: "sketch" }],
        }),
        unmodeledCount: 1,
        coverage: { parameters: "Full" },
        issues: [],
        parameterUnits: {},
      },
    }),
  );
  const { bridge, fence } = makeBridge(docKey, true, invoke);

  const executors = podsExecutors(bridge, { podsRoot: root, sdk: sdkSessions });
  const result = familyCaptureResultSchema.parse(
    await runPodCommand(executors, "family.capture", docKey, fence, {
      pod: podId,
      path: "settings/family/exhaust-fan.json",
    }),
  );

  expect(result.familyName).toBe("Exhaust Fan");
  expect(result.unmodeledCount).toBe(1);
  const written = JSON.parse(
    await readFile(join(podDir, "settings/family/exhaust-fan.json"), "utf8"),
  ) as Record<string, unknown>;
  expect(written.$schema).toBe(FAMILY_MODEL_SCHEMA);
  expect(written.unmodeled).toBeUndefined();
});
