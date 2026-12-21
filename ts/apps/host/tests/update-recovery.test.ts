import { NodeHttpServer } from "@effect/platform-node";
import { stateKind } from "@pe/host-contracts/node/kinds";
import type { Envelope } from "@pe/host-contracts/pe-revit-contract";
import { Layer } from "effect";
import { HttpRouter } from "effect/http";
import { randomUUID } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "vite-plus/test";
import { z } from "zod";
import { mkdtempSync, stateFixture } from "../../../tests/isolated-home/storage.ts";
import {
  createUpdateReader,
  UpdateReader,
  type UpdateFact,
  type UpdateRunner,
} from "../src/update-reader.ts";
import {
  rejectedUpdateLookup,
  updateAdmissionKind,
  validateReceipt,
  validateUpdatePlan,
  type Admission,
  type Receipt,
} from "../src/update-record.ts";
import { updateRoutes } from "../src/update-route.ts";
import { interpretUpdate, mergeReceipt } from "../src/update-status.ts";

const automaticOffKind = stateKind({
  schema: z.string(),
  place: () => "Automatic update pause",
  segments: () => ["host-update-automatic-off"],
});

const env = <T>(
  result: T,
  exitCode = 0,
  diagnostics: Array<{ code: string; detail: string }> = [],
): Envelope<T> =>
  ({
    result,
    resolved: null,
    diagnostics,
    binary: {
      origin: "installed-global",
      assembly: "Pe.Revit.Cli.dll",
      sha256: "0".repeat(64),
      informationalVersion: "0.1.0-beta.249",
      hostExecutable: "pe-revit.exe",
    },
    command: {
      cwd: ".",
      commandRoot: ".",
      commandRule: "installed-executable",
      commandManifest: "product.payloads.json",
    },
    nextSteps: [],
    guide: "install",
    related: [],
    exitCode,
    contract: { hash: "0".repeat(64), sdkVersion: "0.1.0-beta.249" },
    effect: { state: "read", name: "update" },
  }) as unknown as Envelope<T>;

const makePlan = (
  planId: string,
  observedAtUtc: string,
  overrides: Record<string, unknown> = {},
) => ({
  installedRoot: "/installed/pe",
  available: true,
  blockers: [],
  current: "0.7.42",
  effects: {
    close: [{ pid: 4242, processStartUtc: observedAtUtc }],
    reopen: ["C:\\A.rvt"],
    restartYears: [2026],
  },
  feed: "https://feed.invalid",
  latest: "0.7.43",
  msi: {
    digest: "sha256:abc",
    name: "Pe.Tools-0.7.43.msi",
    size: 10_485_760,
    url: "https://msi.invalid",
  },
  observedAtUtc,
  planId,
  product: "Pe.Tools",
  quiet: true,
  revits: [
    {
      kind: "identified",
      answering: true,
      blockers: [],
      custody: "controlled",
      documents: [
        {
          central: null,
          isModified: false,
          openId: "open-1",
          path: "C:\\A.rvt",
          persistence: "file",
          reopenSource: "C:\\A.rvt",
          title: "Tower A",
        },
      ],
      idle: true,
      modal: null,
      pid: 4242,
      processStartUtc: observedAtUtc,
      queue: null,
      sessionId: "sess-1",
      unknown: false,
      year: 2026,
    },
  ],
  ...overrides,
});

const leg = (
  name: Receipt["legs"][number]["name"],
  status: string,
  observedAtUtc: string,
  extra: { argument?: string | null; detail?: string | null; exitCode?: number | null } = {},
) => ({
  name,
  status,
  observedAtUtc,
  argument: extra.argument ?? null,
  detail: extra.detail ?? null,
  exitCode: extra.exitCode ?? null,
});

const makeReceipt = (
  requestId: string,
  planId: string,
  state: Receipt["state"],
  legs: unknown[],
  overrides: Record<string, unknown> = {},
): Receipt =>
  validateReceipt(
    {
      state,
      requestId,
      planId,
      readerPath: null,
      receiptPath: `/tmp/${requestId}.100-1.started.json`,
      reopen: ["C:\\A.rvt"],
      restartYears: [2026],
      legs,
      stub: { pid: 9999, processStartUtc: "2026-12-21T10:00:00.000Z" },
      outcome: { installation: "unknown", restoration: "unknown", successor: "unknown" },
      timings: null,
      timingsStatus: "none",
      ...overrides,
    },
    requestId,
    planId,
  );

const opResultEnvelope = (
  requestId: string,
  receipt: unknown,
  extra: Record<string, unknown> = {},
) =>
  env({
    requestId,
    response: {
      requestId,
      key: "update.apply",
      result: receipt,
      ...extra,
    },
  });

const makeAdmission = (requestId: string, planId: string, t0: string): Admission => ({
  requestId,
  planId,
  admittedAtUtc: t0,
  deadlineAtUtc: new Date(Date.parse(t0) + 15 * 60_000).toISOString(),
  port: 43123,
  revits: [{ pid: 4242, label: "Tower A" }],
  reopenNames: [{ source: "C:\\A.rvt", title: "Tower A" }],
  receiptObservedAtUtc: null,
  bannerShownAtUtc: null,
  receipt: null,
  receiptError: null,
  candidate: "0.7.43",
  fromVersion: "0.7.42",
  source: "command",
  launchFailure: null,
  discardedAtUtc: null,
});

test("B4 validators enforce SDK refinements, leg table rules, stage monotonicity and verdicts", () => {
  const planId = randomUUID();
  const requestId = randomUUID();
  const t0 = "2026-12-21T10:00:00.000Z";
  const t1 = "2026-12-21T10:00:05.000Z";
  const t2 = "2026-12-21T10:00:10.000Z";

  // Plan validation preserves confirmed SDK fields without projecting away extra properties.
  const validPlan = { ...makePlan(planId, t0), extraField: "kept" };
  expect(validateUpdatePlan(validPlan)).toBe(validPlan);
  expect(() => validateUpdatePlan(makePlan(planId, t0, { installedRoot: null }))).toThrow();
  expect(() => validateUpdatePlan(makePlan("", t0))).toThrow();
  expect(() => validateUpdatePlan(makePlan(planId, t0, { available: true, latest: null }))).toThrow(
    "An available update must name its version.",
  );

  // Receipt validation enforces exact request/plan equality, leg/status pairs and argument shapes.
  expect(() =>
    validateReceipt(
      makeReceipt(requestId, planId, "running", [leg("handoff", "ok", t0)]),
      randomUUID(),
      planId,
    ),
  ).toThrow("does not match");
  expect(() =>
    makeReceipt(requestId, planId, "running", [leg("stop", "ok", t0, { argument: "not-a-pid" })]),
  ).toThrow();
  expect(() =>
    makeReceipt(requestId, planId, "running", [leg("reopen", "ok", t0, { argument: "" })]),
  ).toThrow();
  expect(() => makeReceipt(requestId, planId, "running", [leg("handoff", "failed", t0)])).toThrow();
  expect(() =>
    makeReceipt(requestId, planId, "running", [leg("download", "ok", t0, { argument: "extra" })]),
  ).toThrow();
  expect(() =>
    validateReceipt(
      { ...makeReceipt(requestId, planId, "running", []), state: "unrecognised" },
      requestId,
      planId,
    ),
  ).toThrow();

  // Stage monotonicity: never regress to earlier stage or shorter same-stage running snapshot;
  // allow same-stage independent observations; terminal state is immutable.
  const base = makeAdmission(requestId, planId, t0);
  const atHandoff = mergeReceipt(
    base,
    makeReceipt(requestId, planId, "running", [
      leg("download", "ok", t0),
      leg("stop", "ok", t0, { argument: "4242" }),
      leg("handoff", "ok", t0),
    ]),
    t0,
    null,
  );
  expect(interpretUpdate(atHandoff).status).toBe("handoff");

  // Earlier stage ignored
  const regressed = mergeReceipt(
    atHandoff,
    makeReceipt(requestId, planId, "running", [leg("download", "ok", t0)]),
    t1,
    null,
  );
  expect(regressed).toBe(atHandoff);

  // Stage 6 independent observations advance when legs grow
  const atRelaunch = mergeReceipt(
    atHandoff,
    makeReceipt(requestId, planId, "running", [
      leg("handoff", "ok", t0),
      leg("install", "ok", t1),
      leg("relaunch", "ok", t1),
    ]),
    t1,
    null,
  );
  const atReopenAndSuccessor = mergeReceipt(
    atRelaunch,
    makeReceipt(requestId, planId, "running", [
      leg("handoff", "ok", t0),
      leg("install", "ok", t1),
      leg("relaunch", "ok", t1),
      leg("reopen", "failed", t2, { argument: "C:\\A.rvt", detail: "locked" }),
      leg("successor", "failed", t2, { detail: "pid 8888 did not answer" }),
    ]),
    t2,
    null,
  );
  expect(atReopenAndSuccessor).not.toBe(atRelaunch);
  const pendingOutcome = interpretUpdate(atReopenAndSuccessor);
  expect(pendingOutcome).toMatchObject({
    status: "pending",
    evidence: {
      kind: "attempted",
      installation: "succeeded",
      revitStart: "succeeded",
      reopening: { verdict: "failed", documents: ["Tower A"] },
      restart: "not-ready",
    },
  });

  // Incomplete restoration => warning; terminal state does not regress on later running snapshot
  const warningRecord = mergeReceipt(
    atReopenAndSuccessor,
    makeReceipt(
      requestId,
      planId,
      "ok",
      [
        leg("stop", "ok", t0, { argument: "4242" }),
        leg("handoff", "ok", t0),
        leg("install", "ok", t1),
        leg("reopen", "failed", t2, { argument: "C:\\A.rvt" }),
        leg("done", "warning", t2),
      ],
      { outcome: { installation: "ok", restoration: "incomplete", successor: "ok" } },
    ),
    t2,
    null,
  );
  expect(interpretUpdate(warningRecord)).toMatchObject({
    status: "warning",
    evidence: {
      kind: "attempted",
      closure: [{ session: "Tower A", verdict: "succeeded" }],
      reopening: { verdict: "failed", documents: ["Tower A"] },
      reason: "Pe.Tools installed the update, but recovery was incomplete.",
    },
  });
  expect(mergeReceipt(warningRecord, atHandoff.receipt!, t2, null)).toBe(warningRecord);

  // Unobserved install => failed
  const unobserved = mergeReceipt(
    base,
    makeReceipt(requestId, planId, "failed", [
      leg("handoff", "ok", t0),
      leg("install", "unobserved", t1),
    ]),
    t1,
    null,
  );
  expect(interpretUpdate(unobserved)).toMatchObject({
    status: "failed",
    evidence: {
      kind: "attempted",
      installation: "not-confirmed",
      reason: "Tools could not confirm the installer result.",
    },
  });
});

test("B5 file-backed persistence before launch, lost ack, read-only preclaim resume, successor recovery and exact UpdateFact", async () => {
  const root = stateFixture(mkdtempSync(join(tmpdir(), "pe-update-rec-")));
  const file = updateAdmissionKind.in(root);
  const automaticOff = automaticOffKind.in(root);
  let clockMs = Date.parse("2026-12-21T10:00:00.000Z");
  const now = () => new Date(clockMs).toISOString();
  const planId = randomUUID();
  const facts: UpdateFact[] = [];
  const handoffs: Array<{ requestId: string; warningMs: number }> = [];
  const seenArgv: Array<{ args: string[]; detached: boolean | undefined }> = [];
  let persistedBeforeRun: Record<string, unknown> | null = null;
  let capturedRequestId = "";

  const originRun: UpdateRunner = async (args, detached) => {
    seenArgv.push({ args, detached });
    if (args.includes("check")) return env(makePlan(planId, now()));
    if (args.includes("apply")) {
      // File MUST already be persisted on disk BEFORE launch has effects!
      expect(existsSync(file.path)).toBe(true);
      persistedBeforeRun = JSON.parse(readFileSync(file.path, "utf8")) as Record<string, unknown>;
      capturedRequestId = String(persistedBeforeRun.requestId);
      // Simulate lost launch acknowledgement (pipe dropped / host lost mid-launch)
      throw Error("pipe lost before reply");
    }
    if (args.includes("result")) {
      // Origin recovers running handoff from SDK op result
      const receipt = makeReceipt(capturedRequestId, planId, "running", [
        leg("download", "ok", now()),
        leg("handoff", "ok", now()),
      ]);
      return opResultEnvelope(capturedRequestId, receipt);
    }
    throw Error(`Unexpected args: ${args.join(" ")}`);
  };

  const origin = createUpdateReader({
    file,
    automaticOff,
    run: originRun,
    installed: true,
    pid: 1111,
    boundPort: () => 45123,
    now,
    fact: (f) => facts.push(f),
    handoff: (requestId, warningMs) => handoffs.push({ requestId, warningMs }),
  });

  await origin.refresh(true);
  const applied = await origin.apply(planId, "automatic");
  expect(persistedBeforeRun).toMatchObject({
    planId,
    source: "automatic",
    port: 45123,
    candidate: "0.7.43",
    fromVersion: "0.7.42",
  });
  expect(seenArgv.find((c) => c.args.includes("apply"))?.args).toContain("--no-shortcut-args");
  expect(seenArgv.find((c) => c.args.includes("apply"))?.detached).toBe(true);
  expect(applied.lifecycle).toMatchObject({ state: "handing-off", requestId: capturedRequestId });
  expect(handoffs).toEqual([{ requestId: capturedRequestId, warningMs: 0 }]);

  // Owner transitions handing-off -> host-stopping
  origin.stopping();
  expect(origin.current().lifecycle.state).toBe("host-stopping");

  // Successor host boots from the SAME file on disk!
  clockMs += 15_000;
  const beforePreclaim = readFileSync(file.path, "utf8");
  const successorFacts: UpdateFact[] = [];
  const successorHandoffs: string[] = [];
  const terminalReceipt = makeReceipt(
    capturedRequestId,
    planId,
    "ok",
    [
      leg("download", "ok", "2026-12-21T10:00:01.000Z"),
      leg("handoff", "ok", "2026-12-21T10:00:02.000Z"),
      leg("install", "ok", "2026-12-21T10:00:10.000Z"),
      leg("successor", "ok", "2026-12-21T10:00:12.000Z"),
      leg("done", "ok", "2026-12-21T10:00:14.000Z"),
    ],
    { outcome: { installation: "ok", restoration: "ok", successor: "ok" } },
  );

  const successor = createUpdateReader({
    file,
    automaticOff,
    run: async (args) => {
      if (args.includes("result")) return opResultEnvelope(capturedRequestId, terminalReceipt);
      return env(makePlan(randomUUID(), now(), { available: false, latest: null }));
    },
    installed: true,
    pid: 2222,
    now,
    fact: (f) => successorFacts.push(f),
    handoff: (id) => successorHandoffs.push(id),
  });

  // Pre-claim resumeHandoff MUST stay strictly read-only and return saved port + requestId
  expect(await successor.resumeHandoff()).toEqual({ port: 45123, requestId: capturedRequestId });
  expect(readFileSync(file.path, "utf8")).toBe(beforePreclaim);

  // Successor refreshes without feed check -> recovers terminal receipt, announces exact UpdateFact ONCE
  const recovered = await successor.refresh(false);
  expect(recovered.lifecycle).toMatchObject({
    state: "result",
    requestId: capturedRequestId,
    version: "0.7.43",
    outcome: { status: "ok" },
  });
  expect(recovered.showUpdateResult).toBe(true);
  expect(successorHandoffs).toEqual([]); // Only the admitting host exits for its handoff!
  expect(successorFacts).toEqual([
    {
      kind: "settled",
      requestId: capturedRequestId,
      state: "ok",
      version: "0.7.43",
      fromVersion: "0.7.42",
      elapsedMs: 14_000,
      receipt: terminalReceipt,
      detail: null,
      automatic: true,
      failedLeg: null,
      exitCode: null,
    },
  ]);

  // Reloading / marking shown never re-announces the settled UpdateFact
  await successor.respond(capturedRequestId, "shown");
  await successor.refresh(false);
  expect(successorFacts).toHaveLength(1);
});

test("B5 rejected bytes lookup, discard replay guard, abandon, delayed previous result, pause/resume and HTTP routes", async () => {
  const root = stateFixture(mkdtempSync(join(tmpdir(), "pe-update-routes-")));
  const file = updateAdmissionKind.in(root);
  const automaticOff = automaticOffKind.in(root);
  let clockMs = Date.parse("2026-12-21T11:00:00.000Z");
  const now = () => new Date(clockMs).toISOString();

  // 1. Rejected bytes on disk with unknown SDK request -> preclaim resumeHandoff is read-only; refresh writes discard watermark.
  const staleReq = randomUUID();
  const stalePlan = randomUUID();
  const rejectedBytes = JSON.stringify({ requestId: staleReq, planId: stalePlan, bad: true });
  writeFileSync(file.path, rejectedBytes);
  expect(rejectedUpdateLookup(file)).toEqual({ requestId: staleReq, planId: stalePlan });

  let currentPlanId = randomUUID();
  const applyGate = Promise.withResolvers<void>();
  let delayedReceipt: Receipt | null = null;
  const facts: UpdateFact[] = [];

  const reader = createUpdateReader({
    file,
    automaticOff,
    installed: true,
    pid: 3333,
    now,
    fact: (f) => facts.push(f),
    run: async (args) => {
      if (args.includes("check")) return env(makePlan(currentPlanId, now()));
      if (args.includes("result")) {
        if (delayedReceipt && args.includes(delayedReceipt.requestId))
          return opResultEnvelope(delayedReceipt.requestId, delayedReceipt);
        return env(null, 2, [{ code: "op.unknown-request", detail: "not found" }]);
      }
      if (args.includes("apply")) {
        await applyGate.promise;
        throw Error("apply interrupted");
      }
      throw Error(`Unexpected args: ${args.join(" ")}`);
    },
  });

  // Read-only pre-claim resumeHandoff preserves rejected bytes verbatim
  expect(await reader.resumeHandoff()).toBeNull();
  expect(readFileSync(file.path, "utf8")).toBe(rejectedBytes);

  // Refresh recovers unknown rejected file into discard watermark and fetches a fresh plan
  clockMs += 1_000;
  await reader.refresh(true);
  expect(JSON.parse(readFileSync(file.path, "utf8"))).toMatchObject({
    discardedAtUtc: expect.any(String),
  });

  // Mount real updateRoutes over HTTP WebHandler
  const web = HttpRouter.toWebHandler(
    Layer.mergeAll(
      updateRoutes,
      Layer.succeed(UpdateReader, reader),
      NodeHttpServer.layerHttpServices,
    ),
  );
  const call = async (path: string, init?: RequestInit) => {
    const res = await web.handler(new Request(`http://127.0.0.1${path}`, init));
    return { status: res.status, json: (await res.json()) as Record<string, unknown> };
  };

  try {
    // GET /host/update & timings & automatic toggle
    expect((await call("/host/update?timings=1")).status).toBe(200);
    expect((await call("/host/update")).json).toMatchObject({ automatic: true });

    // POST /host/update/automatic validates boolean and toggles marker file without restart
    expect(
      (
        await call("/host/update/automatic", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ enabled: "yes" }),
        })
      ).status,
    ).toBe(400);
    expect(
      (
        await call("/host/update/automatic", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ enabled: false }),
        })
      ).json,
    ).toMatchObject({ automatic: false });
    expect(reader.current().automatic).toBe(false);
    expect(
      (
        await call("/host/update/automatic", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ enabled: true }),
        })
      ).json,
    ).toMatchObject({ automatic: true });

    // POST /host/update rejects invalid planId and invalid surface with 400
    expect(
      (
        await call("/host/update", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ planId: "not-a-uuid" }),
        })
      ).status,
    ).toBe(400);
    expect(
      (
        await call("/host/update", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ planId: currentPlanId, surface: "invalid" }),
        })
      ).status,
    ).toBe(400);

    // Replay guard refuses a plan checked before discard
    const preDiscardPlan = randomUUID();
    expect(
      (
        await call("/host/update", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ planId: preDiscardPlan }),
        })
      ).status,
    ).toBe(409);

    // Re-check after discard so plan.observedAtUtc > discardedAtUtc
    clockMs += 5_000;
    currentPlanId = randomUUID();
    await call("/host/update?recheck=1");

    // Start apply (stays in preparing)
    const applyPromise = call("/host/update", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ planId: currentPlanId, surface: "web" }),
    });
    await expect.poll(() => reader.current().requestId).toBeTruthy();
    const activeRequestId = reader.current().requestId!;

    // Dismiss refused while blocking (< 15 min)
    expect(
      (
        await call("/host/update", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ requestId: activeRequestId, action: "dismiss" }),
        })
      ).status,
    ).toBe(409);

    // Advance past 15-minute deadline -> dismiss succeeds, then abandon succeeds and pauses version!
    clockMs += 15 * 60_000 + 1_000;
    expect(
      (
        await call("/host/update", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ requestId: activeRequestId, action: "dismiss" }),
        })
      ).status,
    ).toBe(200);
    expect(reader.current().lifecycle).toMatchObject({ dialog: "dismissed" });

    expect(
      (
        await call("/host/update", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ requestId: activeRequestId, action: "abandon" }),
        })
      ).status,
    ).toBe(200);
    applyGate.resolve();
    const abandonedReply = await applyPromise;
    expect(abandonedReply).toMatchObject({
      status: 409,
      json: {
        accepted: false,
        status: "abandoned",
        requestId: activeRequestId,
        planId: currentPlanId,
      },
    });
    expect(reader.current().pausedVersion).toBe("0.7.43");

    // Resume automatic updates for paused version (mismatched version -> 409, exact version -> 200)
    expect(
      (
        await call("/host/update", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ action: "resume", version: "9.9.9" }),
        })
      ).status,
    ).toBe(409);
    expect(
      (
        await call("/host/update", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ action: "resume", version: "0.7.43" }),
        })
      ).status,
    ).toBe(200);
    expect(reader.current().pausedVersion).toBeNull();

    // Delayed result for the abandoned request arrives later -> recovered in previousResults & shown works!
    clockMs += 10_000;
    delayedReceipt = makeReceipt(
      activeRequestId,
      currentPlanId,
      "failed",
      [
        leg("handoff", "ok", now()),
        leg("install", "failed", now(), { detail: "msi 1603", exitCode: 1603 }),
      ],
      { outcome: { installation: "failed", restoration: "none", successor: "none" } },
    );
    await reader.refresh(false);
    expect(reader.current().previousResults).toHaveLength(1);
    expect(reader.current().previousResults?.[0]).toMatchObject({
      abandoned: true,
      result: { requestId: activeRequestId, outcome: { status: "failed" } },
    });
    expect(facts).toContainEqual(
      expect.objectContaining({
        kind: "settled",
        requestId: activeRequestId,
        state: "failed",
        failedLeg: "install",
        exitCode: 1603,
        automatic: false,
      }),
    );

    // Mark delayed previous result shown -> after 120s banner hides
    expect(
      (
        await call("/host/update", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ requestId: activeRequestId, action: "shown" }),
        })
      ).status,
    ).toBe(200);
    clockMs += 120_000;
    expect(reader.current().previousResults).toEqual([]);
  } finally {
    await web.dispose();
  }
});

test("B5 rejected live handoff read-only preclaim, sdkOnly UpdateFact, coalescing, stronger refresh and late handoff warning", async () => {
  const root = stateFixture(mkdtempSync(join(tmpdir(), "pe-update-edge-")));
  const file = updateAdmissionKind.in(root);
  let clockMs = Date.parse("2026-12-21T12:00:00.000Z");
  const now = () => new Date(clockMs).toISOString();

  // 1. Rejected bytes with a LIVE running handoff in SDK: resumeHandoff is read-only and returns { port: null, requestId }
  const reqId = randomUUID();
  const planId = randomUUID();
  const raw = JSON.stringify({ requestId: reqId, planId, legacy: true });
  writeFileSync(file.path, raw);
  let receiptState: "running" | "ok" = "running";
  const sdkFacts: UpdateFact[] = [];

  const sdkReader = createUpdateReader({
    file,
    installed: true,
    pid: 4444,
    now,
    fact: (f) => sdkFacts.push(f),
    run: async (args) => {
      if (args.includes("result")) {
        const legs =
          receiptState === "running"
            ? [leg("handoff", "ok", now())]
            : [leg("handoff", "ok", now()), leg("install", "ok", now()), leg("done", "ok", now())];
        return opResultEnvelope(
          reqId,
          makeReceipt(reqId, planId, receiptState, legs, {
            outcome:
              receiptState === "ok"
                ? { installation: "ok", restoration: "ok", successor: "ok" }
                : { installation: "unknown", restoration: "unknown", successor: "unknown" },
          }),
        );
      }
      return env(makePlan(randomUUID(), now(), { available: false, latest: null }));
    },
  });

  expect(await sdkReader.resumeHandoff()).toEqual({ port: null, requestId: reqId });
  expect(readFileSync(file.path, "utf8")).toBe(raw); // strictly read-only

  await sdkReader.refresh(false);
  expect(sdkReader.current().requestId).toBe(reqId);
  receiptState = "ok";
  clockMs += 5_000;
  await sdkReader.refresh(false);
  expect(sdkFacts).toEqual([
    expect.objectContaining({
      kind: "settled",
      requestId: reqId,
      state: "ok",
      elapsedMs: null,
      automatic: null,
      fromVersion: null,
      version: null,
    }),
  ]);

  // 2. Same-plan coalescing, different-plan refusal, stronger feed refresh, late handoff warning (5000ms) & launch failure
  const root2 = stateFixture(mkdtempSync(join(tmpdir(), "pe-update-coalesce-")));
  const file2 = updateAdmissionKind.in(root2);
  let plan2 = randomUUID();
  let applyCalls = 0;
  let checkCalls = 0;
  const checkGate = Promise.withResolvers<void>();
  const applyGate = Promise.withResolvers<void>();
  const warnings: Array<{ requestId: string; warningMs: number }> = [];

  const reader2 = createUpdateReader({
    file: file2,
    installed: true,
    pid: 5555,
    now,
    handoff: (requestId, warningMs) => warnings.push({ requestId, warningMs }),
    run: async (args) => {
      if (args.includes("check")) {
        checkCalls += 1;
        if (checkCalls === 1) await checkGate.promise;
        return env(makePlan(plan2, now()));
      }
      if (args.includes("apply")) {
        applyCalls += 1;
        await applyGate.promise;
        // Advance past 15-minute preparation deadline before handoff receipt arrives!
        clockMs += 15 * 60_000 + 2_000;
        const stored = JSON.parse(readFileSync(file2.path, "utf8")) as { requestId: string };
        return env(
          makeReceipt(stored.requestId, plan2, "running", [
            leg("download", "ok", now()),
            leg("handoff", "ok", now()),
          ]),
        );
      }
      return env(null, 2, [{ code: "op.unknown-request", detail: "none" }]);
    },
  });

  // Stronger refresh: refresh(false) in flight followed by refresh(true) runs the feed check
  const pNoFeed = reader2.refresh(false);
  const pWithFeed = reader2.refresh(true);
  checkGate.resolve();
  await Promise.all([pNoFeed, pWithFeed]);
  expect(checkCalls).toBe(1);

  // Coalesce identical planId & refuse different planId while in flight
  const a1 = reader2.apply(plan2, "web");
  const a2 = reader2.apply(plan2, "web");
  await expect(reader2.apply(randomUUID(), "web")).rejects.toThrow(
    "Another update is already in progress.",
  );
  applyGate.resolve();
  const [r1, r2] = await Promise.all([a1, a2]);
  expect(applyCalls).toBe(1);
  expect(r1.requestId).toBe(r2.requestId);
  expect(warnings).toEqual([{ requestId: r1.requestId!, warningMs: 5_000 }]);

  // Launch failure on update.not-installed diagnostic
  const root3 = stateFixture(mkdtempSync(join(tmpdir(), "pe-update-launchfail-")));
  const file3 = updateAdmissionKind.in(root3);
  const plan3 = randomUUID();
  const reader3 = createUpdateReader({
    file: file3,
    installed: true,
    pid: 6666,
    now,
    run: async (args) => {
      if (args.includes("check")) return env(makePlan(plan3, now()));
      return env(null, 1, [{ code: "update.not-installed", detail: "missing" }]);
    },
  });
  await reader3.refresh(true);
  const failed = await reader3.apply(plan3, "command");
  expect(failed.lifecycle).toMatchObject({
    state: "result",
    outcome: {
      status: "failed",
      evidence: { kind: "not-attempted", reason: "Tools could not find its installed updater." },
    },
  });
});
