import {
  attention,
  dialogWords,
  type Caller,
  type CapabilityActOutcome,
  type Machine,
} from "@pe/host-contracts/agent";
import { HOST_CONTEXT_HEADER, HOST_RUNTIME_SERVICE_HEADER } from "@pe/host-contracts/contracts";
import { reveal } from "@pe/host-contracts/credential-read";
import { ActionResultError } from "@pe/product-catalog/client/actions";
import { randomUUID } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { expect, onTestFinished, test } from "vite-plus/test";
import { unwrapDoOutcome } from "../../../packages/mcps/src/shared/scripting.ts";
import {
  fakeSdk,
  isolatedRevitState,
  openRevit,
  sessionCensus,
  type SdkReply,
} from "../../../tests/isolated-home/fake-sdk.ts";
import { mkdtempSync } from "../../../tests/isolated-home/storage.ts";
import { mintContext, retireContext } from "../src/page-identity.ts";
import {
  bootHost,
  DOC_KEY,
  jsonReply,
  makeSessionRef,
  openMcpSession,
  rawHttp,
  SDK_SESSION_ID,
  SESSION_ID,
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
const PEA_BEARER = "pea-dialog-waiting";

const readyRow = openRevit(revitInfo, []);
const waitingRow = openRevit(revitInfo, []);
const dialogsResult = {
  pid: revitInfo.pid,
  elevatedWindowRefused: false,
  dialogs: [
    {
      hwndHex: `0x${HWND.toString(16)}`,
      pid: revitInfo.pid,
      className: "#32770",
      title: TITLE,
      bodyText: TEXT,
      isModal: true,
      buttons: [{ text: "Keep" }, { text: "Drop" }],
      observationDigest: "obs-1",
    },
  ],
};
const noDialogsReply: SdkReply = {
  result: { pid: revitInfo.pid, elevatedWindowRefused: false, dialogs: [] },
};
const dialogsReply: SdkReply = { result: dialogsResult };

function withLimit<T>(promise: Promise<T>, ms: number, label: string): Promise<T> {
  return Promise.race([
    promise,
    new Promise<never>((_, reject) =>
      setTimeout(() => reject(new Error(`${label} did not answer within ${ms}ms`)), ms),
    ),
  ]);
}

async function setupDialogHost(options: {
  exchange: Parameters<typeof bootHost>[0]["exchange"];
  initialReplies?: Record<string, SdkReply>;
}) {
  const dir = mkdtempSync(join(tmpdir(), "pe-dialog-waiting-"));
  const sdk = fakeSdk(dir);
  const say = (replies: Record<string, SdkReply>) =>
    sdk.say({
      replies: {
        "session list": sessionCensus([readyRow]),
        "doc list": { result: { state: "ok", documents: [] } },
        "session dialogs": noDialogsReply,
        ...replies,
      },
    });
  say(options.initialReplies ?? {});

  const host = await bootHost({
    exchange: options.exchange,
    revitState: () => isolatedRevitState(dir, sdk),
    mcpSessions: new Map([
      [
        PEA_BEARER,
        {
          thread: "thread-1",
          turn: "turn-1",
          stopRequested: false,
          ancestors: [],
          initiatingRole: "owner" as const,
        },
      ],
    ]),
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

  await expect.poll(async () => (await readMachine()).revit.sessions?.length).toBeGreaterThan(0);

  const postDo = (
    ctx: typeof peaCtx,
    body: Record<string, unknown>,
    extraHeaders?: Record<string, string>,
  ) =>
    rawHttp(`${host.baseUrl}/pe/do`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        [HOST_CONTEXT_HEADER]: reveal(ctx),
        ...extraHeaders,
      },
      body: JSON.stringify(body),
    });

  const sessionListCount = () =>
    sdk.asked().filter((line) => line.startsWith("sessions.list")).length;

  return { host, sdk, say, peaCtx, humanCtx, readMachine, postDo, sessionListCount };
}

function waitingOn(outcome: CapabilityActOutcome, id: string): string {
  expect(outcome).toMatchObject({
    kind: "executed",
    result: { kind: "receipt", receipt: { id, state: "running" } },
  });
  const waiting =
    outcome.kind === "executed" && outcome.result.kind === "receipt"
      ? outcome.result.waiting
      : undefined;
  expect(waiting).toContain(`Revit is showing "${TITLE}": "${TEXT}"`);
  return waiting!;
}

test("dialog-waiting names title and text on the page, running action, and queued action for Pea and human, then clears and settles", async () => {
  let releaseFirst = false;
  let firstRequestId: string | null = null;
  let sayRef: ((replies: Record<string, SdkReply>) => void) | null = null;

  const { say, peaCtx, humanCtx, readMachine, postDo, sessionListCount } = await setupDialogHost({
    exchange: (_sessionId, request) => {
      if (request.method === "POST" && request.path === "/op/run") {
        const body = JSON.parse(request.body ?? "{}") as { requestId: string; key: string };
        if (firstRequestId === null) {
          firstRequestId = body.requestId;
          sayRef?.({
            "session list": sessionCensus([waitingRow]),
            "session dialogs": dialogsReply,
          });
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
  });
  sayRef = say;

  const runningId = randomUUID();
  const runningPromise = postDo(peaCtx, {
    id: runningId,
    key: "op:scripting.execute",
    target: { kind: "document", key: DOC_KEY },
    input: { workspaceKey: "default", scriptContent: "Result(new { first = true });" },
  });

  const runningRes = await withLimit(runningPromise, 12_000, "running action");
  expect(runningRes.status, runningRes.text).toBe(200);
  const runningOutcome = JSON.parse(runningRes.text) as CapabilityActOutcome;
  const runningSays = waitingOn(runningOutcome, runningId);
  expect(runningSays).toContain(
    `op:instances.read {"read":"dialogs","session":{"pid":${revitInfo.pid}}}`,
  );
  expect(runningSays).toContain(`op:action.read {"id":"${runningId}"} returns its result`);

  let peaError: unknown;
  try {
    unwrapDoOutcome(runningOutcome);
  } catch (err) {
    peaError = err;
  }
  expect(peaError).toBeInstanceOf(ActionResultError);
  expect((peaError as ActionResultError).action).toMatchObject({
    state: "running",
    id: runningId,
  });
  expect((peaError as Error).message).toContain("do not send it again");
  expect((peaError as Error).message).toContain(TITLE);
  expect((peaError as Error).message).toContain(TEXT);

  const machine = await readMachine();
  const waits = attention(machine);
  expect(waits.join(" ")).toContain(TITLE);
  expect(waits.join(" ")).toContain(TEXT);

  const queuedPeaId = randomUUID();
  const queuedPeaRes = await withLimit(
    postDo(peaCtx, {
      id: queuedPeaId,
      key: "op:scripting.execute",
      target: { kind: "document", key: DOC_KEY },
      input: { workspaceKey: "default", scriptContent: "Result(new { second = true });" },
    }),
    5_000,
    "queued Pea action",
  );
  const queuedPea = JSON.parse(queuedPeaRes.text) as CapabilityActOutcome;
  waitingOn(queuedPea, queuedPeaId);

  const queuedHumanId = randomUUID();
  const queuedHumanRes = await withLimit(
    postDo(humanCtx, {
      id: queuedHumanId,
      key: "op:scripting.execute",
      target: { kind: "document", key: DOC_KEY },
      input: { workspaceKey: "default", scriptContent: "Result(new { third = true });" },
    }),
    5_000,
    "queued human action",
  );
  const queuedHuman = JSON.parse(queuedHumanRes.text) as CapabilityActOutcome;
  waitingOn(queuedHuman, queuedHumanId);

  const actionRead = await postDo(peaCtx, { key: "op:action.read", input: { id: runningId } });
  expect(JSON.parse(actionRead.text)).toMatchObject({
    kind: "executed",
    result: { kind: "receipt", receipt: { id: runningId, state: "running" } },
  });

  releaseFirst = true;
  say({ "session list": sessionCensus([readyRow]), "session dialogs": noDialogsReply });

  for (const id of [runningId, queuedPeaId, queuedHumanId]) {
    await expect
      .poll(async () => {
        const r = await postDo(peaCtx, { key: "op:action.read", input: { id } });
        return (JSON.parse(r.text) as { result?: { receipt?: { state?: string } } }).result?.receipt
          ?.state;
      })
      .toBe("succeeded");
  }

  await expect
    .poll(async () => attention(await readMachine()).join(" "), { timeout: 10_000 })
    .not.toContain(TITLE);

  const countAfterClear = sessionListCount();
  await delay(4_000);
  expect(sessionListCount()).toBe(countAfterClear);
}, 40_000);

test("an action sent through /actions makes the published machine state show the dialog", async () => {
  let release = false;
  let reqId: string | null = null;
  let sayRef: ((replies: Record<string, SdkReply>) => void) | null = null;

  const { host, say, humanCtx, readMachine } = await setupDialogHost({
    exchange: (_sessionId, request) => {
      if (request.method === "POST" && request.path === "/op/run") {
        const body = JSON.parse(request.body ?? "{}") as { requestId: string; key: string };
        reqId = body.requestId;
        sayRef?.({
          "session list": sessionCensus([waitingRow]),
          "session dialogs": dialogsReply,
        });
        return jsonReply({ verdict: "started", requestId: body.requestId, key: body.key });
      }
      if (request.method === "GET" && reqId && request.path.endsWith(reqId)) {
        return release
          ? jsonReply({
              verdict: "ok",
              requestId: reqId,
              key: "scripting.execute",
              result: { status: "Succeeded", output: { ok: true } },
              touched: { kind: "none" },
            })
          : jsonReply({ verdict: "started", requestId: reqId, key: "scripting.execute" });
      }
      return jsonReply({ verdict: "failed", code: "Unavailable", detail: "unexpected" }, 409);
    },
  });
  sayRef = say;

  const admit = await rawHttp(`${host.baseUrl}/actions`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      [HOST_CONTEXT_HEADER]: reveal(humanCtx),
    },
    body: JSON.stringify({
      id: randomUUID(),
      key: "scripting.execute",
      target: { kind: "document", key: DOC_KEY, fence: host.currentFence() },
      input: { workspaceKey: "default", scriptContent: "Result(new { ok = true });" },
    }),
  });
  expect(admit.status, admit.text).toBe(202);

  await expect
    .poll(async () => attention(await readMachine()).join(" "), { timeout: 12_000 })
    .toContain(`"${TITLE}": "${TEXT}" (window 0x2329, buttons: Keep, Drop)`);

  release = true;
  say({ "session list": sessionCensus([readyRow]), "session dialogs": noDialogsReply });
  await expect
    .poll(async () => attention(await readMachine()).join(" "), { timeout: 10_000 })
    .not.toContain(TITLE);
}, 30_000);

test("with no running action or a fast action there is no extra session list call", async () => {
  const { humanCtx, postDo, sessionListCount } = await setupDialogHost({
    exchange: (_sessionId, request) => {
      if (request.method === "POST" && request.path === "/op/run") {
        const body = JSON.parse(request.body ?? "{}") as { requestId: string; key: string };
        return jsonReply({
          verdict: "ok",
          requestId: body.requestId,
          key: body.key,
          result: { status: "Succeeded", output: { fast: true } },
          touched: { kind: "none" },
        });
      }
      return jsonReply({ verdict: "failed", code: "Unavailable", detail: "unexpected" }, 409);
    },
  });

  await delay(500);
  const before = sessionListCount();
  const fastRes = await postDo(humanCtx, {
    id: randomUUID(),
    key: "op:scripting.execute",
    target: { kind: "document", key: DOC_KEY },
    input: { workspaceKey: "default", scriptContent: "Result(new { fast = true });" },
  });
  expect(fastRes.status).toBe(200);
  expect(JSON.parse(fastRes.text)).toMatchObject({ kind: "executed" });

  await delay(4_000);
  expect(sessionListCount()).toBe(before);
}, 20_000);

test("a dialog in another Revit does not end the wait on this Revit", async () => {
  const otherPid = revit.id + 1;
  const otherStart = new Date(revit.startUtcUnixMs + 60_000).toISOString();
  const otherRow = openRevit({ id: "sdk-other", pid: otherPid, processStartUtc: otherStart }, []);
  let startedAt = 0;
  let reqId: string | null = null;

  const { host, peaCtx, postDo, readMachine } = await setupDialogHost({
    initialReplies: {
      "session list": sessionCensus([readyRow, otherRow]),
      [`seat.dialogs:${otherPid}`]: {
        result: {
          pid: otherPid,
          elevatedWindowRefused: false,
          dialogs: [
            {
              hwndHex: "0x1e61",
              pid: otherPid,
              className: "#32770",
              title: "Other Revit Dialog",
              bodyText: "Dialog in second Revit",
              isModal: true,
              buttons: [],
              observationDigest: "obs-other",
            },
          ],
        },
      },
    },
    exchange: (_sessionId, request) => {
      if (request.method === "POST" && request.path === "/op/run") {
        const body = JSON.parse(request.body ?? "{}") as { requestId: string; key: string };
        reqId = body.requestId;
        startedAt = Date.now();
        return jsonReply({ verdict: "started", requestId: body.requestId, key: body.key });
      }
      if (request.method === "GET" && reqId && request.path.endsWith(reqId)) {
        if (Date.now() - startedAt < 4_500) {
          return jsonReply({ verdict: "started", requestId: reqId, key: "scripting.execute" });
        }
        return jsonReply({
          verdict: "ok",
          requestId: reqId,
          key: "scripting.execute",
          result: { status: "Succeeded", output: { mine: true } },
          touched: { kind: "none" },
        });
      }
      return jsonReply({ verdict: "failed", code: "Unavailable", detail: "unexpected" }, 409);
    },
  });

  await host.setSessions([
    makeSessionRef(),
    {
      ...makeSessionRef(),
      sessionId: "revit-other-session",
      sdkSessionId: "sdk-other",
      process: { id: otherPid, startUtcUnixMs: Date.parse(otherStart), instanceId: "other" },
    },
  ]);

  await expect
    .poll(async () => attention(await readMachine()).join(" "), { timeout: 10_000 })
    .toContain("Other Revit Dialog");

  const res = await withLimit(
    postDo(peaCtx, {
      id: randomUUID(),
      key: "op:scripting.execute",
      target: { kind: "document", key: DOC_KEY, session: SESSION_ID },
      input: { workspaceKey: "default", scriptContent: "Result(new { mine = true });" },
    }),
    15_000,
    "action on unaffected Revit",
  );
  expect(res.status, res.text).toBe(200);
  expect(JSON.parse(res.text)).toMatchObject({
    kind: "executed",
    result: { kind: "receipt", receipt: { state: "succeeded" } },
  });
}, 30_000);

test("a failed session dialogs read still gives the title without inventing text", async () => {
  let reqId: string | null = null;
  let release = false;
  let sayRef: ((replies: Record<string, SdkReply>) => void) | null = null;

  const { say, peaCtx, readMachine, postDo } = await setupDialogHost({
    exchange: (_sessionId, request) => {
      if (request.method === "POST" && request.path === "/op/run") {
        const body = JSON.parse(request.body ?? "{}") as { requestId: string; key: string };
        reqId = body.requestId;
        sayRef?.({
          "session list": sessionCensus([waitingRow]),
          "session dialogs": {
            result: {
              pid: revitInfo.pid,
              elevatedWindowRefused: false,
              dialogs: [
                {
                  hwndHex: `0x${HWND.toString(16)}`,
                  pid: revitInfo.pid,
                  className: "#32770",
                  title: TITLE,
                  bodyText: "",
                  isModal: true,
                  buttons: [],
                  observationDigest: "obs-notext",
                },
              ],
            },
          },
        });
        return jsonReply({ verdict: "started", requestId: body.requestId, key: body.key });
      }
      if (request.method === "GET" && reqId && request.path.endsWith(reqId)) {
        return release
          ? jsonReply({
              verdict: "ok",
              requestId: reqId,
              key: "scripting.execute",
              result: { status: "Succeeded", output: { ok: true } },
              touched: { kind: "none" },
            })
          : jsonReply({ verdict: "started", requestId: reqId, key: "scripting.execute" });
      }
      return jsonReply({ verdict: "failed", code: "Unavailable", detail: "unexpected" }, 409);
    },
  });
  sayRef = say;

  const res = await withLimit(
    postDo(peaCtx, {
      id: randomUUID(),
      key: "op:scripting.execute",
      target: { kind: "document", key: DOC_KEY },
      input: { workspaceKey: "default", scriptContent: "Result(new { ok = true });" },
    }),
    12_000,
    "failed dialogs read",
  );
  const outcome = JSON.parse(res.text) as CapabilityActOutcome;
  if (outcome.kind !== "executed" || outcome.result.kind !== "receipt")
    throw new Error(`expected a running receipt, got ${res.text}`);
  expect(outcome.result.waiting).toContain(
    `Revit is showing "${TITLE}", whose text could not be read (window 0x2329), and`,
  );
  expect(outcome.result.waiting).not.toContain(`"${TITLE}":`);
  expect(attention(await readMachine()).join(" ")).toContain(`Revit 2026 waits on "${TITLE}"`);
  expect(dialogWords([])).toBe("a dialog");
  expect(
    dialogWords([
      { ...dialogsResult.dialogs[0]!, title: "Revit", bodyText: "", buttons: [{ text: "OK" }] },
    ]),
  ).toBe('"Revit", whose text could not be read (window 0x2329, buttons: OK)');

  release = true;
}, 30_000);

test("a script that outlives Pea's wait reads as running with its next calls, and the same id later reads its result", async () => {
  let release = false;
  const sent: string[] = [];
  const { host } = await setupDialogHost({
    exchange: (_sessionId, request) => {
      const requestId = sent[0];
      if (request.method === "POST" && request.path === "/op/run") {
        const body = JSON.parse(request.body ?? "{}") as { requestId: string; key: string };
        sent.push(body.requestId);
        return jsonReply({ verdict: "started", requestId: body.requestId, key: body.key });
      }
      if (request.method === "GET" && requestId && request.path.endsWith(requestId))
        return jsonReply({
          verdict: release ? "ok" : "started",
          requestId,
          key: "scripting.execute",
          ...(release && {
            result: { status: "Succeeded", data: { walls: 12 }, diagnostics: [] },
            touched: { kind: "none" },
          }),
        });
      return jsonReply({ verdict: "failed", code: "Unavailable", detail: "unexpected" }, 409);
    },
  });
  const pea = await openMcpSession(host.baseUrl, { authorization: `Bearer ${PEA_BEARER}` });

  const running = await pea.callTool("pe_do", {
    key: "op:scripting.execute",
    documentKey: DOC_KEY,
    input: { scriptContent: "Result(new { walls = 12 });", timeoutSeconds: 1200 },
    timeoutSeconds: 5,
  });
  expect(running.isError, running.text).toBe(false);
  expect(running.parsed).not.toHaveProperty("ok");
  const { actionId, message, elapsedSeconds, limitSeconds, state, read, stop } = running.parsed
    .result as Record<string, never>;
  expect({ state, limitSeconds, read, stop }).toEqual({
    state: "running",
    limitSeconds: 1200,
    read: { key: "op:action.read", input: { id: actionId }, timeoutSeconds: 300 },
    stop: { key: "op:action.cancel", input: { id: actionId } },
  });
  expect(message).toContain("do not send it again");
  expect(elapsedSeconds).toBeGreaterThanOrEqual(1);

  const readNow = await pea.callTool("pe_do", { key: "op:action.read", input: { id: actionId } });
  expect(readNow.parsed).toMatchObject({ ok: true, result: { state: "running", actionId } });

  const readToTheEnd = pea.callTool("pe_do", read);
  release = true;
  const finished = await readToTheEnd;
  expect(finished.parsed).toMatchObject({
    ok: true,
    result: { action: { id: actionId, state: "succeeded" }, response: { data: { walls: 12 } } },
  });
  expect(sent).toHaveLength(1);
}, 40_000);
