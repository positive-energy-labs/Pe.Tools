import { attention, type Caller, type Machine } from "@pe/host-contracts/agent";
import { HOST_CONTEXT_HEADER, HOST_RUNTIME_SERVICE_HEADER } from "@pe/host-contracts/contracts";
import { reveal } from "@pe/host-contracts/credential-read";

import { randomUUID } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { expect, onTestFinished, test } from "vite-plus/test";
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

  const sessionListCount = () =>
    sdk.asked().filter((line) => line.startsWith("sessions.list")).length;

  return { host, sdk, say, peaCtx, humanCtx, readMachine, sessionListCount };
}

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
