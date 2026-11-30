import {
  fixtureDocumentKey,
  fixtureFence,
} from "../../../packages/agent-contracts/tests/document-fixture.ts";
import { Effect } from "effect";
import { expect, test, vi } from "vite-plus/test";

// Count how often a script's gates ask the SDK for the target incarnation.
const reads = vi.hoisted(() => ({ count: 0 }));
vi.mock("../src/native-receipts.ts", async (original) => ({
  ...(await original<typeof import("../src/native-receipts.ts")>()),
  readOriginalProcess: async (pid: number, processStartUtc: string) => {
    reads.count++;
    return { pid, processStartUtc, executable: "Revit.exe" };
  },
}));
const { commandResources } = await import("../src/command-reads.ts");

const start = Date.parse("2026-11-10T08:00:00.000Z");
const process = {
  pid: 10,
  processStartUtc: new Date(start).toISOString(),
  executable: "Revit.exe",
};
const act = {
  key: fixtureDocumentKey("C:/probe.rvt"),
  fence: fixtureFence({ openId: "open-1" }),
};
const attachment = {
  sessionId: "session-1",
  sdkSessionId: "pe.app-25",
  connected: true,
  processId: process.pid,
  processStartUtcUnixMs: start,
  state: { openDocuments: [{ openId: "open-1", ...act }] },
};
const resources = (sockets = [attachment]) =>
  commandResources({ list: Effect.succeed(sockets) } as never, {} as never, async () => undefined);
const dependency = {
  kind: "incarnation",
  probe: { target: { kind: "document", ...act, session: attachment.sessionId }, process },
  expected: true,
} as never;
const moments = ["admit", "authorize", "consented", "turn", "prepared", "step", "dispatch"];

test("the SDK proves the incarnation at the first gate and the last before dispatch, not at every gate", async () => {
  reads.count = 0;
  for (const moment of moments) await resources().probe(dependency, moment);
  expect(reads.count).toBe(2);
});

test("a probe that names no moment asks the SDK", async () => {
  reads.count = 0;
  await resources().probe(dependency);
  expect(reads.count).toBe(1);
});

test.each([
  ["a different PID", [{ ...attachment, processId: 99 }]],
  ["a different start time", [{ ...attachment, processStartUtcUnixMs: start + 1 }]],
  ["a missing attachment", []],
  ["a disconnected attachment", [{ ...attachment, connected: false }]],
] as const)("between the SDK proofs the turn gate refuses %s", async (_, sockets) => {
  await expect(resources([...sockets]).probe(dependency, "turn")).rejects.toThrow(
    "Original process incarnation or document lifetime is no longer available",
  );
});
