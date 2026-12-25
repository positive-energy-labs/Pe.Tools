import {
  attention,
  type Caller,
  type CapabilityActOutcome,
  type Machine,
} from "@pe/host-contracts/agent";
import { HOST_CONTEXT_HEADER, HOST_RUNTIME_SERVICE_HEADER } from "@pe/host-contracts/contracts";
import { reveal } from "@pe/host-contracts/credential-read";
import { unwrapDoOutcome } from "../../../packages/mcps/src/shared/scripting.ts";
import { ActionResultError } from "@pe/product-catalog/client/actions";
import { randomUUID } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, onTestFinished, test } from "vite-plus/test";
import { fakeSdk, openRevit, sessionCensus } from "../../../tests/isolated-home/fake-sdk.ts";
import { mkdtempSync } from "../../../tests/isolated-home/storage.ts";
import { mintContext, retireContext } from "../src/page-identity.ts";
import {
  bootHost,
  DOC_KEY,
  jsonReply,
  makeSessionRef,
  rawHttp,
  SDK_SESSION_ID,
} from "./action-host.ts";
import { settle } from "./effect-test.ts";

const { process: revit } = makeSessionRef();
const revitInfo = {
  id: SDK_SESSION_ID,
  pid: revit.id,
  processStartUtc: new Date(revit.startUtcUnixMs).toISOString(),
};
const TITLE = "Pe drive dialog";
const TEXT = "Nothing depends on this answer.";
const HWND = 9001;

const readyRow = openRevit(revitInfo, []);
const waitingRow = openRevit(revitInfo, [], {
  bridge: {
    phase: "dialog-waiting",
    modal: { class: "#32770", handle: HWND, title: TITLE },
  },
});
const dialogsReply = {
  result: {
    detail: null,
    expectSession: "/receipts/one.json",
    id: revitInfo.id,
    lifecycle: null,
    nativeRequestId: null,
    phase: "listed",
    pid: revitInfo.pid,
    processStartUtc: revitInfo.processStartUtc,
    recentSessionEvent: null,
    requestId: null,
    sessionJournal: "/journal",
    state: "ok",
    target: null,
    windows: [
      {
        childTexts: [TEXT],
        handle: String(HWND),
        identity: null,
        modal: true,
        title: TITLE,
        windowClass: "#32770",
      },
    ],
  },
};

function withLimit<T>(promise: Promise<T>, ms: number, label: string): Promise<T> {
  return Promise.race([
    promise,
    new Promise<never>((_, reject) =>
      setTimeout(() => reject(new Error(`${label} did not answer within ${ms}ms`)), ms),
    ),
  ]);
}

test("dialog-waiting names title and text on the page, running action, and queued action for Pea and human", async () => {
  const dir = mkdtempSync(join(tmpdir(), "pe-dialog-waiting-"));
  const sdk = fakeSdk(dir);
  const sayReady = () =>
    sdk.say({
      replies: {
        "session list": sessionCensus([readyRow]),
        "doc list": { result: { state: "ok", documents: [] } },
        "session dialogs": dialogsReply,
      },
    });
  const sayWaiting = () =>
    sdk.say({
      replies: {
        "session list": sessionCensus([waitingRow]),
        "doc list": { result: { state: "ok", documents: [] } },
        "session dialogs": dialogsReply,
      },
    });
  sayReady();

  let releaseFirst = false;
  let firstRequestId: string | null = null;
  const host = await bootHost({
    exchange: (_sessionId, request) => {
      if (request.method === "POST" && request.path === "/op/run") {
        const body = JSON.parse(request.body ?? "{}") as { requestId: string; key: string };
        if (firstRequestId === null) {
          firstRequestId = body.requestId;
          sayWaiting();
          return jsonReply({ verdict: "started", requestId: body.requestId, key: body.key });
        }
        return jsonReply({
          verdict: "ok",
          requestId: body.requestId,
          key: body.key,
          result: { status: "Succeeded", output: { second: true } },
          touched: { kind: "none" },
        });
      }
      if (request.method === "GET" && firstRequestId && request.path.endsWith(firstRequestId)) {
        if (!releaseFirst) {
          return jsonReply({
            verdict: "started",
            requestId: firstRequestId,
            key: "scripting.execute",
          });
        }
        return jsonReply({
          verdict: "ok",
          requestId: firstRequestId,
          key: "scripting.execute",
          result: { status: "Succeeded", output: { first: true } },
          touched: { kind: "none" },
        });
      }
      return jsonReply({ verdict: "failed", code: "Unavailable", detail: "unexpected" }, 409);
    },
    revitState: () => ({
      kind: "isolated",
      recentsFile: join(dir, "recents.json"),
      sessionFilesRoot: join(dir, "sdk-files"),
      sdkEnv: {
        PE_SESSION_FILES_ROOT: join(dir, "sdk-files"),
        PE_SESSION_REGISTRY_ROOT: join(dir, "sdk-registry"),
        PATH: sdk.path,
      },
    }),
  });
  onTestFinished(() => host.close());

  const run = { thread: "thread-1", turn: "turn-1" };
  await settle(host.runs.open(run, [], false));
  const peaCaller: Caller = {
    kind: "pea",
    context: "t3:thread-1:turn-1",
    thread: run.thread,
    run,
  };
  const peaCtx = mintContext(peaCaller);
  const humanCtx = mintContext({ kind: "human", via: "cli" });
  onTestFinished(() => {
    retireContext(peaCtx);
    retireContext(humanCtx);
  });

  const readMachine = async (): Promise<Machine> => {
    const res = await rawHttp(`${host.baseUrl}/pe/reads/value`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        [HOST_RUNTIME_SERVICE_HEADER]: host.serviceName,
      },
      body: JSON.stringify({ read: "host.resource", args: { kind: "machine" } }),
    });
    return (JSON.parse(res.text) as { value: Machine }).value;
  };

  await expect.poll(async () => (await readMachine()).revit.sessions?.length).toBe(1);

  const postDo = (ctx: typeof peaCtx, id: string, scriptContent: string) =>
    rawHttp(`${host.baseUrl}/pe/do`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        [HOST_CONTEXT_HEADER]: reveal(ctx),
      },
      body: JSON.stringify({
        id,
        key: "op:scripting.execute",
        target: { kind: "document", key: DOC_KEY },
        input: { workspaceKey: "default", scriptContent },
      }),
    });

  const runningId = randomUUID();
  const runningPromise = postDo(peaCtx, runningId, "Result(new { first = true });");

  const runningRes = await withLimit(runningPromise, 12_000, "running action");
  expect(runningRes.status, runningRes.text).toBe(200);
  const runningOutcome = JSON.parse(runningRes.text) as CapabilityActOutcome;
  expect(runningOutcome).toMatchObject({
    kind: "refused",
    code: "capability.pending",
    actionId: runningId,
  });
  if (runningOutcome.kind !== "refused") throw new Error("expected refused");
  expect(runningOutcome.reason).toContain(TITLE);
  expect(runningOutcome.reason).toContain(TEXT);
  expect(runningOutcome.reason).toContain("Revit");
  expect(runningOutcome.reason.toLowerCase()).toMatch(/do not send|don't send/);

  let peaError: unknown;
  try {
    unwrapDoOutcome("op:scripting.execute", runningOutcome);
  } catch (err) {
    peaError = err;
  }
  expect(peaError).toBeInstanceOf(ActionResultError);
  expect((peaError as ActionResultError).action).toMatchObject({
    state: "detached",
    id: runningId,
    acceptance: "admitted",
  });
  expect((peaError as Error).message).toContain(TITLE);
  expect((peaError as Error).message).toContain(TEXT);

  const machine = await readMachine();
  const waits = attention(machine);
  expect(waits.join(" ")).toContain(TITLE);
  expect(waits.join(" ")).toContain(TEXT);

  const queuedPeaId = randomUUID();
  const queuedPeaRes = await withLimit(
    postDo(peaCtx, queuedPeaId, "Result(new { second = true });"),
    5_000,
    "queued Pea action",
  );
  const queuedPea = JSON.parse(queuedPeaRes.text) as CapabilityActOutcome;
  expect(queuedPea).toMatchObject({
    kind: "refused",
    code: "capability.pending",
    actionId: queuedPeaId,
  });
  if (queuedPea.kind !== "refused") throw new Error("expected refused");
  expect(queuedPea.reason).toContain(TITLE);
  expect(queuedPea.reason).toContain(TEXT);
  expect(queuedPea.reason.toLowerCase()).toMatch(/do not send|don't send/);

  const queuedHumanId = randomUUID();
  const queuedHumanRes = await withLimit(
    postDo(humanCtx, queuedHumanId, "Result(new { third = true });"),
    5_000,
    "queued human action",
  );
  const queuedHuman = JSON.parse(queuedHumanRes.text) as CapabilityActOutcome;
  expect(queuedHuman).toMatchObject({
    kind: "refused",
    code: "capability.pending",
    actionId: queuedHumanId,
  });
  if (queuedHuman.kind !== "refused") throw new Error("expected refused");
  expect(queuedHuman.reason).toContain(TITLE);
  expect(queuedHuman.reason).toContain(TEXT);
  expect(queuedHuman.reason.toLowerCase()).not.toMatch(/do not send|don't send/);

  const actionRead = await rawHttp(`${host.baseUrl}/pe/do`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      [HOST_CONTEXT_HEADER]: reveal(peaCtx),
    },
    body: JSON.stringify({ key: "op:action.read", input: { id: runningId } }),
  });
  expect(JSON.parse(actionRead.text)).toMatchObject({
    kind: "executed",
    result: { kind: "receipt", receipt: { id: runningId, state: "running" } },
  });

  releaseFirst = true;
  sayReady();
}, 40_000);
