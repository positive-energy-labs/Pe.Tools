import { BridgeWireCodes } from "@pe/host-contracts/pe-revit-contract";
import { mkdtemp, writeFile, readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { replay } from "./sdk-replay.ts";
import { tmpdir } from "node:os";
import { expect, test } from "vite-plus/test";
import type { ActionStep } from "@pe/host-contracts/agent";
import { opResultArgv, sessionListArgv } from "@pe/host-contracts/pe-revit-contract";
import {
  nativeReceiptArgs,
  readNativeReceipt,
  readOriginalProcess,
} from "../src/native-receipts.ts";
import { originalProcess, sdkEnvelope, sdkSessions } from "./native-receipt-fixture.ts";
import { withFakeSdkCli } from "./sdk-cli-fixture.ts";

const step: ActionStep = {
  id: "11111111-1111-4111-8111-111111111111",
  key: "surveys.partition",
  kind: "native",
  input: { zoneRegion: 1 },
  transport: "sdk",
  state: "unknown",
  error: "reply lost",
  status: 503,
};

test("a timed-out result without a receipt records an unknown verdict", async () => {
  const recovered = await withFakeSdkCli(
    () => sdkEnvelope({ requestId: step.id, state: "timed-out" }),
    () => readNativeReceipt(step, originalProcess),
  );
  expect(recovered.observation.verdict).toBe("unknown");
});

test("process-exit recovery marks only a dispatched bridge request uncertain", async () => {
  const envelope = JSON.parse(sdkEnvelope({ requestId: step.id, state: "abandoned" }));
  envelope.diagnostics = [
    {
      code: "op.process-dead",
      data: { kind: "process", pid: null, processStartUtc: null, sessionId: null },
      detail: "Original process exited",
      fix: null,
    },
  ];
  const read = () => JSON.stringify(envelope);
  await withFakeSdkCli(read, async () => {
    const bridge = await readNativeReceipt(
      { ...step, transport: "bridge", dispatchedAt: "2026-11-13T00:00:00Z" },
      originalProcess,
    );
    expect(bridge.step).toMatchObject({
      state: "failed",
      transport: "bridge",
      touched: { kind: "unknown", reason: "process-exit" },
    });
    const sdk = await readNativeReceipt(
      { ...step, transport: "sdk", dispatchedAt: "2026-11-13T00:00:00Z" },
      originalProcess,
    );
    expect(sdk.step).not.toHaveProperty("touched");
  });
});
test("original process freeze requires one exact bridge incarnation before native dispatch", async () => {
  const args = sessionListArgv({ pid: 42 });
  expect(await withFakeSdkCli(sdkSessions, () => readOriginalProcess(42, 1000))).toEqual(
    originalProcess,
  );
  await expect(
    withFakeSdkCli(
      () => sdkSessions(args),
      () => readOriginalProcess(42, 1001),
    ),
  ).rejects.toThrow(/Cannot prove/);
  const census = JSON.parse(await sdkSessions(args));
  const row = census.result.sessions[0];
  const nearMatch = {
    ...row,
    process: { ...originalProcess, processStartUtc: "1970-01-01T00:00:01.0000001Z" },
  };
  census.result.sessions = [nearMatch];
  await expect(
    withFakeSdkCli(
      () => JSON.stringify(census),
      () => readOriginalProcess(42, originalProcess.processStartUtc),
    ),
  ).rejects.toThrow(/Cannot prove/);
  for (const rows of [
    [],
    [{ ...row, process: { ...originalProcess, pid: 43 } }],
    [{ ...row, process: { ...originalProcess, processStartUtc: "invalid" } }],
    [{ ...row, case: "unverifiable-receipt" }],
    [row, row],
    [row, nearMatch],
  ]) {
    census.result.sessions = rows;
    await expect(
      withFakeSdkCli(
        () => JSON.stringify(census),
        () => readOriginalProcess(42, 1000),
      ),
    ).rejects.toThrow(/Cannot prove/);
  }
});
test("production SDK reader uses exact generated selector; mismatched or unresolved saved receipts never authorize replay", async () => {
  const dir = await mkdtemp(join(tmpdir(), "pe-sdk-receipt-"));
  const file = join(dir, "sdk-envelope.json");
  const receipt = {
    requestId: step.id,
    key: step.key,
    pid: originalProcess.pid,
    processStartUtc: originalProcess.processStartUtc,
    verdict: "ok",
    responsePath: "recorded by SDK",
    startedUtc: originalProcess.processStartUtc,
    completedUtc: "1970-01-01T00:00:02.0000000Z",
  };
  const result = {
    state: "ok",
    requestId: step.id,
    receipt,
    response: {
      payload: { written: true },
      touched: { kind: "wrote", transactions: [], added: 0, modified: 1, deleted: 0 },
    },
  };
  const read = async (args: readonly string[]) => {
    const selector = {
      requestId: step.id,
      pid: originalProcess.pid,
      processStartUtc: originalProcess.processStartUtc,
      key: step.key,
    };
    expect(args).toEqual(opResultArgv(selector));
    expect(args).toContain(originalProcess.processStartUtc);
    return readFile(file, "utf8");
  };
  try {
    await withFakeSdkCli(read, async () => {
      expect(nativeReceiptArgs(step.id, originalProcess, step.key)).toContain(
        String(originalProcess.pid),
      );
      await writeFile(file, sdkEnvelope(result));
      expect((await readNativeReceipt(step, originalProcess)).step).toMatchObject({
        id: step.id,
        transport: "sdk",
        state: "succeeded",
        result: { written: true },
        touched: result.response.touched,
        opReceipt: { requestId: step.id, key: step.key, verdict: "ok" },
      });
      for (const altered of [
        { ...result, requestId: "another-request" },
        ...[
          { requestId: "another-request" },
          { key: "surveys.adopt" },
          { pid: 43 },
          { processStartUtc: "1970-01-01T00:00:01.0000001Z" },
        ].map((patch) => ({ ...result, receipt: { ...receipt, ...patch } })),
        // `running`, a refusal, a failed read and a dead or superseded incarnation never settle.
        ...["running", "refused", "failed", "abandoned"].map((state) => ({
          ...result,
          state,
        })),
      ]) {
        await writeFile(file, sdkEnvelope(altered));
        expect((await readNativeReceipt(step, originalProcess)).step).toEqual(step);
      }
      await writeFile(
        file,
        sdkEnvelope({
          ...result,
          state: "failed",
          receipt: { ...receipt, verdict: "failed" },
          response: { error: "central unreachable", statusCode: 409, touched: { kind: "none" } },
        }),
      );
      expect((await readNativeReceipt(step, originalProcess)).step).toEqual({
        id: step.id,
        key: step.key,
        kind: step.kind,
        input: step.input,
        state: "failed",
        error: "central unreachable",
        status: 409,
        transport: "sdk",
        opReceipt: {
          requestId: step.id,
          key: step.key,
          pid: originalProcess.pid,
          processStartUtc: originalProcess.processStartUtc,
          verdict: "failed",
        },
        touched: { kind: "none" },
      });
      await writeFile(
        file,
        sdkEnvelope({
          ...result,
          state: "refused",
          receipt: { ...receipt, verdict: "refused" },
          response: {
            error: "queue refusal",
            statusCode: 423,
            outcome: BridgeWireCodes.QueueUnresponsive,
            touched: { kind: "none" },
          },
        }),
      );
      const refused = await readNativeReceipt(step, originalProcess);
      expect(refused.observation.verdict).toBe("refused");
      expect(refused.step).toMatchObject({
        id: step.id,
        state: "failed",
        notDispatched: true,
      });
      await writeFile(
        file,
        sdkEnvelope({
          ...result,
          state: "cancelled",
          receipt: { ...receipt, verdict: "cancelled" },
          response: {
            error: "stopped at checkpoint",
            statusCode: 499,
            touched: { kind: "rolledBack" },
          },
        }),
      );
      expect((await readNativeReceipt(step, originalProcess)).step).toMatchObject({
        id: step.id,
        state: "cancelled",
        error: "stopped at checkpoint",
        status: 499,
      });
      for (const altered of [
        {
          ...result,
          state: "cancelled",
          receipt: { ...receipt, verdict: "cancelled" },
          response: undefined,
        },
        {
          ...result,
          state: "cancelled",
          receipt: { ...receipt, verdict: "cancelled" },
          response: { error: "not cancellation", statusCode: 500 },
        },
        {
          ...result,
          state: "cancelled",
          receipt: { ...receipt, verdict: "cancelled", key: "surveys.adopt" },
          response: { error: "stopped", statusCode: 499 },
        },
      ]) {
        await writeFile(file, sdkEnvelope(altered));
        expect((await readNativeReceipt(step, originalProcess)).step).toEqual(step);
      }
      await writeFile(
        file,
        JSON.stringify({
          ...JSON.parse(sdkEnvelope(result)),
          result: {
            ...result,
            state: "cancelled",
            receipt: { ...receipt, verdict: "cancelled" },
            response: { error: "stopped", statusCode: 499 },
          },
          diagnostics: [
            { code: "session.ambiguous", data: null, detail: "ambiguous evidence", fix: null },
          ],
        }),
      );
      expect((await readNativeReceipt(step, originalProcess)).step).toEqual(step);
      await writeFile(
        file,
        sdkEnvelope({ ...result, response: { payload: null, touched: { kind: "none" } } }),
      );
      expect((await readNativeReceipt(step, originalProcess)).step).toMatchObject({
        state: "succeeded",
        result: null,
      });
    });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

function recordedCensus() {
  const census = JSON.parse(replay("session-list"));
  const selected = census.result.sessions[0];
  // Process facts from the shell-view5 capture, replayed with the pinned fence casing.
  const row = {
    ...selected,
    process: {
      ...selected.process,
      pid: 47812,
      processStartUtc: "2026-11-23T19:33:41.3723299Z",
    },
    bridge: {
      ...selected.bridge,
      documents: [
        {
          ...selected.bridge.documents[0],
          openId: "c768e2465ca844ecad24545686f56405",
          fence: {
            incarnationId: "c683fa3ea81842e8883843cde22ca73c",
            openId: "c768e2465ca844ecad24545686f56405",
            keyEpoch: 0,
          },
        },
      ],
    },
  };
  return { census, selected, row };
}

test("the original process reader excludes a foreign row with a document fence", async () => {
  const { census, selected, row } = recordedCensus();
  const process = selected.process;
  const calls: (readonly string[])[] = [];
  const read = async (args: readonly string[]) => {
    calls.push(args);
    const pid = args[args.indexOf("--pid") + 1];
    census.result.sessions = [selected, row].filter(
      (entry) => !args.includes("--pid") || String(entry.process.pid) === pid,
    );
    return JSON.stringify(census);
  };
  await expect(
    withFakeSdkCli(read, () =>
      readOriginalProcess(process.pid, Date.parse(process.processStartUtc)),
    ),
  ).resolves.toEqual(process);
  expect(calls).toEqual([sessionListArgv({ pid: process.pid })]);
});

test("the original process reader accepts the target row with a document fence", async () => {
  const { census, row } = recordedCensus();
  census.result.sessions = [row];
  await expect(
    withFakeSdkCli(
      () => JSON.stringify(census),
      () => readOriginalProcess(row.process.pid, Date.parse(row.process.processStartUtc)),
    ),
  ).resolves.toEqual(row.process);
});

test("the original process reader refuses SDK diagnostics before decoding evidence", async () => {
  const { census: valid, selected } = recordedCensus();
  valid.result = null;
  valid.diagnostics = [
    { code: "session.row-unreadable", data: null, detail: "read failed", fix: null },
  ];
  await expect(
    withFakeSdkCli(
      () => JSON.stringify(valid),
      () => readOriginalProcess(selected.process.pid, Date.parse(selected.process.processStartUtc)),
    ),
  ).rejects.toThrow("SDK process identity read reported diagnostics");
});
