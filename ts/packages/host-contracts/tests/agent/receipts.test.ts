import { receiptGoldenEnvelope } from "./receipt-fixture.ts";
import { expect, test } from "vite-plus/test";
import {
  receiptBodySchema,
  receiptMatches,
  receiptSchema,
  receiptProducerSchema,
} from "../../src/agent/receipts.ts";
import { heldSchema } from "../../src/agent/guards.ts";

test("a held act requires explicit identity evidence", () => {
  const refusal = { kind: "held", act: "synchronize", message: "Held for a person" };
  expect(heldSchema.safeParse(refusal).success).toBe(false);
  expect(
    heldSchema.safeParse({
      ...refusal,
      identity: { origin: null, documentKey: null },
    }).success,
  ).toBe(true);
});

test.each(["question", "permission"])("the journal rejects retired %s receipts", (kind) => {
  expect(
    receiptSchema.safeParse({
      ...receiptGoldenEnvelope,
      body: { kind, phase: "asked", localRef: { threadId: "t", eventId: "e" } },
    }).success,
  ).toBe(false);
});

test("golden envelope survives JSON without losing wire identity", () => {
  expect(receiptSchema.parse(JSON.parse(JSON.stringify(receiptGoldenEnvelope)))).toEqual(
    receiptGoldenEnvelope,
  );
  expect(
    receiptMatches(receiptGoldenEnvelope, { requestId: receiptGoldenEnvelope.join.requestId }),
  ).toBe(true);
  expect(receiptMatches(receiptGoldenEnvelope, { kinds: ["action"] })).toBe(false);
});
test("untrusted envelope fields, free faults, caller ids and MCP content fail closed", () => {
  const r = receiptGoldenEnvelope;
  for (const bad of [
    { ...r, schema: 2 },
    { ...r, revision: 0 },
    { ...r, component: "host" },
    { ...r, stamp: { ...r.stamp, commit: "unknown" } },
    { ...r, join: { requestId: "C:/private.rvt" } },
    { ...r, body: { kind: "diagnostic", code: "exception private text" } },
    { ...r, body: { kind: "feedback", explicitHumanSubmit: false, localRef: { path: "local" } } },
    { ...r, body: { kind: "usage", event: "app_boot", counters: { input: "secret" } } },
    {
      ...r,
      body: {
        kind: "mcp",
        event: "$mcp_tool_call",
        metadata: {
          source: "server",
          serverName: "pea",
          serverVersion: "1.0.0",
          serverBuild: "build",
          parameters: { secret: true },
        },
      },
    },
  ])
    expect(receiptSchema.safeParse(bad).success).toBe(false);
});
test("update and boot timing counters are closed numbers and one version token", () => {
  const usage = (event: string, counters: unknown) =>
    receiptBodySchema.safeParse({ kind: "usage", event, counters }).success;
  expect(
    usage("update_outcome", {
      downloadMs: 1,
      handoffWaitMs: 2,
      installMs: 3,
      packageVerificationMs: 4,
      fileRemovalMs: 5,
      fileCopyMs: 6,
      hostStartMs: 7,
      trayReadyMs: 8,
      durationMs: 9,
      fromVersion: "0.7.41",
    }),
  ).toBe(true);
  expect(
    usage("app_boot", { bootToListenMs: 10, claimMs: 11, claimAttempts: 1, postUpdate: false }),
  ).toBe(true);
  expect(
    usage("host_fault", { routeCode: "host", faultCode: "claim.refused", claimAttempts: 7 }),
  ).toBe(true);
  for (const bad of [
    { downloadMs: -1 },
    { installMs: "slow" },
    { claimAttempts: 0 },
    { claimAttempts: 1.5 },
    { postUpdate: "yes" },
    { fromVersion: "C:/private path" },
    { trayReadyMs: Number.POSITIVE_INFINITY },
  ])
    expect(usage("update_outcome", bad)).toBe(false);
});
test("missing identity remains explicit local evidence", () => {
  expect(receiptSchema.parse({ ...receiptGoldenEnvelope, stamp: null }).stamp).toBeNull();
});

test("native producers share fact bodies but cannot claim reserved envelope identity", () => {
  const r = receiptGoldenEnvelope;
  const producer = {
    schema: 1,
    id: r.id,
    at: r.at,
    join: r.join,
    body: r.body,
    emitter: { version: r.stamp!.version, build: r.stamp!.build, commit: r.stamp!.commit },
  };
  expect(receiptProducerSchema.parse(producer)).toEqual(producer);
  expect(receiptProducerSchema.safeParse({ ...producer, stamp: r.stamp }).success).toBe(false);
  expect(
    receiptProducerSchema.safeParse({
      ...producer,
      body: {
        kind: "feedback",
        explicitHumanSubmit: true,
        localRef: { path: "secret", feedbackId: r.id },
      },
    }).success,
  ).toBe(false);
});
