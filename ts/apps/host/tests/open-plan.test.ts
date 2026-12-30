import { instancesActions, instancesLaunchSchema, openPlanSchema } from "@pe/host-contracts/agent";
import { DOCUMENT_IDENTITY_AUTHORITY } from "@pe/host-contracts/contracts";
import {
  ERROR_CODES,
  SSE_EVENT_TYPES,
  type TrackedDocumentSummary,
} from "@pe/host-contracts/pe-revit-contract";
import { RevitTransport, type StepContribution } from "@pe/host-core";
import { Effect, Layer, Queue, Stream } from "effect";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, test } from "vite-plus/test";
import { makeOpEnvelope, makeSseEvent } from "../../../packages/host-core/tests/in-memory-layer.ts";
import {
  openModel,
  openRevit,
  sessionCensus,
  type SdkReply,
} from "../../../tests/isolated-home/fake-sdk.ts";
import type { AttachmentRead } from "../src/machine.ts";
import { settle } from "./effect-test.ts";
import { errorOf, sdkHost } from "./sdk-host.ts";

const revit = { id: "sdk-open", pid: 4242, processStartUtc: "2026-12-24T09:00:00.000Z" };
const into = { session: { id: revit.id } };
const where = "Revit 2026 (sdk-open)";
const front = (documents: readonly TrackedDocumentSummary[] = []) =>
  openRevit(revit, documents, { shape: "userWithAddins" });
const PROJECT = "11111111-2222-3333-4444-555555555555";
const MODEL = "66666666-7777-8888-9999-000000000000";
const cloud = `cld://US/{${PROJECT}}Riverside/{${MODEL}}Cloud%20tower%.rvt`;

const opened: SdkReply = {
  result: {
    requestId: "req-open",
    requestDigest: "req-open-digest",
    opName: "docs.open",
    productId: "Pe.Tools",
    effectClass: "sessionMutating",
    verdict: "committed",
    effectKnowledge: "confirmed",
    responseAvailability: "available",
    admittedAtUtc: "2026-12-24T10:00:00.000Z",
    settledAtUtc: "2026-12-24T10:00:00.000Z",
    result: openModel({ title: "Tower" }),
  },
};

async function world(documents: readonly TrackedDocumentSummary[] = []) {
  const h = await sdkHost({
    "session list": sessionCensus([front(documents)]),
    "doc list": { result: { documents } },
    "op:docs.open": opened,
  });
  const file = join(h.dir, "Tower.rvt");
  writeFileSync(file, "a model");
  const opens = () =>
    h.sdk
      .calls()
      .filter((call) => call.method === "ops.invoke" && call.params?.opName === "docs.open");
  const plan = async (input: object) => {
    const receipt = await h.run("instances.plan-open", { into, copy: false, ...input });
    expect(receipt.state, errorOf(receipt)).toBe("succeeded");
    return openPlanSchema.parse("result" in receipt ? receipt.result : null);
  };
  const open = (input: object) => h.run("instances.open", { into, copy: false, ...input });
  return { ...h, file, opens, plan, open };
}

describe("opening says what it will do, then does exactly that", () => {
  test.each([
    [
      "attached",
      { detach: false },
      /if it is the central itself, Revit opens the central directly and makes no local copy/,
    ],
    [
      "detached",
      { detach: true },
      /a detached copy of .* so nothing done there can be synchronized back/,
    ],
    ["linked files required", { links: "refuse" }, /refused if a linked file is missing/],
    ["upgraded", { upgrade: true }, /saving makes that permanent/],
  ])("a local file, %s", async (_name, options, says) => {
    const h = await world();
    const plan = await h.plan({ source: h.file, ...options });
    expect(h.opens()).toEqual([]);
    expect(plan.says).toMatch(says);
    expect(plan.says).toContain(`${h.file} in ${where}`);
    const receipt = await h.open({ source: h.file, ...options, plan: plan.id });
    expect(receipt.state, errorOf(receipt)).toBe("succeeded");
    expect(receipt).toMatchObject({ result: { plan } });
    expect(h.opens()).toHaveLength(1);
    const input = (h.opens()[0]?.params?.input ?? {}) as Record<string, unknown>;
    expect(input.path).toBe(h.file);
  });

  test.each([
    ["keep", /Opens this computer's copy of the cloud model Cloud tower%\.rvt .* keeps any work/],
    ["discard", /^Drops any work .* Cloud tower%\.rvt .* the dropped work cannot be recovered\.$/],
  ])("a cloud model, %s", async (unsynced, says) => {
    const h = await world();
    const plan = await h.plan({ source: cloud, unsynced });
    expect(plan.says).toMatch(says);
    const receipt = await h.open({ source: cloud, unsynced, plan: plan.id });
    expect(receipt.state, errorOf(receipt)).toBe("succeeded");
    expect(h.opens()).toHaveLength(1);
    const input = (h.opens()[0]?.params?.input ?? {}) as Record<string, unknown>;
    expect(input.cloudRegion).toBe("US");
    expect(input.cloudProjectGuid).toBe(PROJECT);
    expect(input.cloudModelGuid).toBe(MODEL);
    expect(input.path).toBeUndefined();
  });

  test("a cloud model without a choice is refused in words that explain both", async () => {
    const h = await world();
    for (const key of ["instances.plan-open", "instances.open"]) {
      const refused = h.run(key, { into, copy: false, source: cloud });
      await expect(refused).rejects.toMatchObject({ problem: "open.unsynced" });
      await expect(refused).rejects.toThrow(/"keep" opens .* "discard" drops that work/);
    }
    await expect(h.open({ source: cloud, unsynced: "keep", detach: true })).rejects.toMatchObject({
      problem: "open.cloud",
    });
    await expect(h.open({ source: h.file, unsynced: "keep" })).rejects.toMatchObject({
      problem: "open.local",
    });
    expect(h.opens()).toEqual([]);
  });

  test("a plan that changed since it was shown opens nothing and says the new one", async () => {
    const h = await world();
    const other = join(h.dir, "elsewhere", "Tower.rvt");
    mkdirSync(join(h.dir, "elsewhere"));
    writeFileSync(other, "another model");
    const recent = (path: string) =>
      writeFileSync(
        join(h.dir, "recents.json"),
        JSON.stringify([
          {
            title: "Tower",
            path,
            isCloud: false,
            region: null,
            projectGuid: null,
            modelGuid: null,
            year: 2026,
            savedYear: 2026,
            rank: 1,
          },
        ]),
      );
    const input = { source: "recent:Tower", detach: true };
    recent(h.file);
    const shown = await h.plan(input);
    expect(shown.says).toContain(h.file);
    recent(other);
    const now = await h.plan(input);
    expect(now.says).toContain(other);
    const refused = h.open({ ...input, plan: shown.id });
    await expect(refused).rejects.toMatchObject({ problem: "open.plan-changed" });
    await expect(refused).rejects.toThrow(now.says);
    await expect(h.open({ ...input, detach: false, plan: now.id })).rejects.toMatchObject({
      problem: "open.plan-changed",
    });
    expect(h.opens()).toEqual([]);
    const receipt = await h.open({ ...input, plan: now.id });
    expect(receipt.state, errorOf(receipt)).toBe("succeeded");
    expect((h.opens()[0]?.params?.input as { path?: string })?.path).toBe(other);
  });

  test("a model already open there, or not on disk, is refused before Revit is asked", async () => {
    const h = await world();
    const missing = join(h.dir, "Gone.rvt");
    await expect(h.open({ source: missing })).rejects.toMatchObject({ problem: "open.missing" });
    const docs = [openModel({ path: h.file })];
    h.sdk.say({
      replies: {
        "session list": sessionCensus([front(docs)]),
        "doc list": { result: { documents: docs } },
        "op:docs.open": opened,
      },
    });
    await expect(h.open({ source: h.file })).rejects.toThrow(`Tower is already open in ${where}`);
    const cloudDocs = [
      openModel({ isCloud: true, cloudProjectGuid: PROJECT, cloudModelGuid: MODEL }),
    ];
    h.sdk.say({
      replies: {
        "session list": sessionCensus([front(cloudDocs)]),
        "doc list": { result: { documents: cloudDocs } },
        "op:docs.open": opened,
      },
    });
    await expect(h.open({ source: cloud, unsynced: "discard" })).rejects.toMatchObject({
      problem: "open.already-open",
    });
    expect(h.opens()).toEqual([]);
  });

  test("discarding worksets changes the plan, sends openAs, and refuses invalid combinations", async () => {
    const h = await world();
    const kept = await h.plan({ source: h.file, detach: true });
    const discarded = await h.plan({ source: h.file, detach: true, worksets: "discard" });
    expect(kept.says).not.toContain("without its worksets");
    expect(discarded.says).toContain(
      `Opens a detached copy of ${h.file} without its worksets in ${where}`,
    );
    expect(discarded.id).not.toBe(kept.id);
    expect((await h.open({ source: h.file, detach: true, plan: kept.id })).state).toBe("succeeded");
    expect(
      (await h.open({ source: h.file, detach: true, worksets: "discard", plan: discarded.id }))
        .state,
    ).toBe("succeeded");
    expect(h.opens().map((call) => call.params?.input)).toEqual([
      { path: h.file, detachFromCentral: true },
      { path: h.file, detachFromCentral: true, openAs: "detached-discard-worksets" },
    ]);
    for (const extra of [{}, { detach: false }]) {
      const bad = instancesLaunchSchema.safeParse({
        into,
        copy: false,
        source: h.file,
        worksets: "discard",
        ...extra,
      });
      expect(bad.success ? "" : bad.error.message).toContain("detach: true");
    }
    const reload = {
      key: openModel({ title: "Tower" }).key.id,
      fence: { incarnationId: "inc-1", openId: "1", keyEpoch: 0 },
    };
    for (const badInput of [
      { into, copy: false, source: h.file, detach: true, worksets: "discard", reload },
      { into, copy: false, source: h.file, detach: true, worksets: "discard", template: true },
      { into, copy: false, source: cloud, detach: true, worksets: "discard", unsynced: "keep" },
    ]) {
      const bad = instancesLaunchSchema.safeParse(badInput);
      expect(bad.success ? "" : bad.error.message).toContain("reload, template, or cloud");
    }
    const save = (worksets: string) =>
      instancesActions["instances.save"].input.safeParse({
        session: {
          selection: { id: revit.id },
          process: {
            pid: revit.pid,
            processStartUtc: revit.processStartUtc,
            executable: "Revit.exe",
          },
        },
        document: reload,
        to: { kind: "save-as", out: h.file, worksets },
      }).success;
    expect([save("strip"), save("preserve")]).toEqual([false, true]);
  });

  test.each([
    [true, undefined],
    [true, "discard"],
    [false, undefined],
    [false, "discard"],
  ] as const)("a copy, workshared %s, worksets %s", async (workshared, worksets) => {
    const calls: string[] = [];
    let openParams: Record<string, unknown> | undefined;
    let started: ReturnType<typeof openRevit> | null = null;
    let copy = { path: "", sha256: "" };
    const rosterQueue = await settle(
      Queue.unbounded<{
        readonly sessions: ReadonlyArray<{
          readonly sessionId: string;
          readonly process: {
            readonly id: number;
            readonly startUtcUnixMs: number;
            readonly instanceId: string;
          };
          readonly year: number;
          readonly sdkSessionId: string;
          readonly buildStamp: string;
          readonly selector: {
            readonly lane: string;
            readonly serviceName: null;
            readonly sourceRoot: null;
            readonly installedRoot: null;
          };
        }>;
        readonly complete: true;
      }>(),
    );
    await settle(Queue.offer(rosterQueue, { sessions: [], complete: true }));
    const step: StepContribution = {
      kind: "pe-revit-operator",
      dispatch: ({ input }) =>
        Effect.sync(() => {
          const sent = input as {
            rpc: string;
            params?: Record<string, unknown>;
            copy?: typeof copy;
          };
          calls.push(sent.rpc);
          if (sent.rpc === "docs.open") openParams = sent.params;
          if (sent.rpc === "session.start") {
            copy = sent.copy!;
            const id = String(sent.params?.launchId ?? revit.id);
            started = openRevit({ ...revit, id }, []);
            h.sdk.say({ replies: { "session list": sessionCensus([started]) } });
            Queue.offerUnsafe(rosterQueue, {
              sessions: [
                {
                  sessionId: id,
                  process: {
                    id: revit.pid,
                    startUtcUnixMs: Date.parse(revit.processStartUtc),
                    instanceId: "inc-1",
                  },
                  year: 2026,
                  sdkSessionId: id,
                  buildStamp: "test",
                  selector: {
                    lane: "dev",
                    serviceName: null,
                    sourceRoot: null,
                    installedRoot: null,
                  },
                },
              ],
              complete: true,
            });
            return {
              kind: "succeeded",
              result: {
                session: started,
                readyReceipts: [{ pipeName: started.products[0]!.pipeName }],
              },
            };
          }
          const document = openModel({
            path: workshared ? null : copy.path,
            isDetached: workshared,
            isWorkshared: workshared,
          });
          h.sdk.say({
            replies: {
              "session list": sessionCensus([started!]),
              "doc list": { result: { documents: [document] } },
            },
          });
          return { kind: "succeeded", result: document };
        }),
      opState: () => Effect.die("unused"),
      cancel: () => Effect.void,
    };
    const transport = Layer.succeed(
      RevitTransport,
      RevitTransport.of({
        roster: Stream.fromQueue(rosterQueue),
        events: () =>
          Stream.succeed(makeSseEvent(1, SSE_EVENT_TYPES.agentReady, {})).pipe(
            Stream.concat(Stream.never),
          ),
        listDocs: () => Effect.succeed([]),
        invokeOp: (_session, req) =>
          Effect.succeed(
            makeOpEnvelope({
              requestId: req.requestId,
              opName: req.opName,
              verdict: "committed",
              effectKnowledge: "confirmed",
              result: { path: copy.path, sha256: copy.sha256, workshared },
            }),
          ),
        getOp: (_session, requestId) =>
          Effect.succeed(
            makeOpEnvelope({
              requestId,
              opName: "op.unknown",
              verdict: "rejected",
              error: { code: ERROR_CODES.OP_NOT_FOUND, message: "Unknown", retryable: false },
            }),
          ),
        cancelOp: (_session, requestId) =>
          Effect.succeed({
            requestId,
            productId: "Pe.Tools",
            cancelRequested: false,
            alreadySettled: false,
          }),
      }),
    );
    const h = await sdkHost(
      { "session list": sessionCensus([]) },
      {
        step,
        transport,
        attachments: () =>
          started
            ? [
                {
                  session: started.launchId,
                  pid: revit.pid,
                  processStartUtcUnixMs: Date.parse(revit.processStartUtc),
                  documents: [],
                  documentIdentity: DOCUMENT_IDENTITY_AUTHORITY,
                } as unknown as AttachmentRead,
              ]
            : [],
      },
    );
    const source = join(h.dir, "Tower.rvt");
    writeFileSync(source, "a model");
    const baseInput = {
      source,
      copy: true,
      into: { start: { year: "2026", owner: "pea", addins: "off" } },
    };
    const input = worksets ? { ...baseInput, worksets } : baseInput;
    const planned = await h.run("instances.plan-open", input);
    const plan = openPlanSchema.parse("result" in planned ? planned.result : null);
    expect(plan.says).toContain(`Copies ${source}`);
    if (worksets) {
      expect(plan.says).toContain("detached without its worksets");
      const plain = await h.run("instances.plan-open", baseInput);
      expect(plan.id).not.toBe(openPlanSchema.parse("result" in plain ? plain.result : null).id);
    } else expect(plan.says).not.toContain("without its worksets");
    const receipt = await h.run("instances.open", { ...input, plan: plan.id });
    expect(receipt.state, errorOf(receipt)).toBe("succeeded");
    expect(calls).toEqual(["session.start", "docs.open"]);
    expect(openParams).toEqual({
      path: copy.path,
      detachFromCentral: workshared,
      ...(workshared && worksets === "discard" ? { openAs: "detached-discard-worksets" } : {}),
      ...(workshared ? { windowMode: "headless" } : {}),
    });
    expect(readFileSync(copy.path, "utf8")).toBe("a model");
  });
});
