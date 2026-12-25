import { HOST_RUNTIME_SERVICE_HEADER } from "@pe/host-contracts/contracts";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout } from "node:timers/promises";
import { expect, onTestFinished, test } from "vite-plus/test";
import { fakeSdk, openRevit, sessionCensus } from "../../../tests/isolated-home/fake-sdk.ts";
import { mkdtempSync } from "../../../tests/isolated-home/storage.ts";
import type { ShellRoster } from "../src/shell-state.ts";
import {
  bootHost,
  DOC_FENCE,
  DOC_KEY,
  jsonReply,
  makeSessionRef,
  rawHttp,
  SDK_SESSION_ID,
} from "./action-host.ts";

type Outcome =
  | {
      kind: "success";
      value: Pick<ShellRoster, "documents"> & { sessions: { sessions: unknown[] } };
    }
  | { kind: "failure"; error: string };
const { process: revit } = makeSessionRef();
const row = openRevit(
  {
    id: SDK_SESSION_ID,
    pid: revit.id,
    processStartUtc: new Date(revit.startUtcUnixMs).toISOString(),
  },
  [],
);

async function start(waitMs: number) {
  const dir = mkdtempSync(join(tmpdir(), "pe-machine-census-"));
  const sdk = fakeSdk(dir);
  sdk.say({
    replies: {
      "session list": { ...sessionCensus([row]), waitMs },
      "doc list": { result: { state: "ok", documents: [] } },
    },
  });
  const host = await bootHost({
    exchange: () => jsonReply({ verdict: "failed", code: "Unavailable", detail: "stand-in" }, 409),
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
  const shell = async () => {
    const answer = await rawHttp(`${host.baseUrl}/pe/reads/value`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        [HOST_RUNTIME_SERVICE_HEADER]: host.serviceName,
      },
      body: JSON.stringify({ read: "host.resource", args: { kind: "shell" } }),
    });
    const { frames } = JSON.parse(answer.text).value as {
      frames: { domain: string; outcome: Outcome }[];
    };
    const [inventory, machine] = ["Inventory", "Machine"].map(
      (domain) => frames.find((frame) => frame.domain === domain)!.outcome,
    ) as [Outcome, Outcome];
    return {
      revits:
        inventory.kind === "success" ? inventory.value.sessions.sessions.length : inventory.error,
      documents:
        inventory.kind === "success"
          ? inventory.value.documents.map(({ key, fence }) => `${key} ${fence?.openId}`)
          : [],
      machine: machine.kind === "success" ? "read" : machine.error,
    };
  };
  const censuses = () => sdk.asked().filter((line) => line.startsWith("session list")).length;
  const settled = async () => {
    let last = -1;
    await expect
      .poll(() => last === (last = censuses()), { interval: 1_500, timeout: 9_000 })
      .toBe(true);
    return last;
  };
  return { host, shell, censuses, settled };
}
const soon = { timeout: 12_000 };
const opened = (key: string, openId: string) => ({
  revits: 1,
  documents: [`${key} ${openId}`],
  machine: "read",
});

test("the machine reading comes back after one inventory change, without the 60 second timer", async () => {
  const { host, shell } = await start(300);
  await expect.poll(shell, soon).toEqual(opened(DOC_KEY, DOC_FENCE.openId));
  for (const epoch of [2, 3, 4]) {
    await host.reopenDocument(`open-b1-${epoch}`, epoch);
    await expect.poll(shell, soon).toEqual(opened(DOC_KEY, `open-b1-${epoch}`));
  }
  await host.closeDocuments();
  await expect.poll(shell, soon).toEqual({ revits: 1, documents: [], machine: "read" });
  await host.setSessions([]);
  await expect.poll(shell, soon).toEqual({ revits: 0, documents: [], machine: "read" });
  await host.setSessions([makeSessionRef()]);
  await expect.poll(shell, soon).toMatchObject({ revits: 1, machine: "read" });
}, 90_000);

test("a Save As that waits behind a slow drive read still gets its machine reading, without the 60 second timer", async () => {
  const { host, shell } = await start(300);
  await expect.poll(shell, soon).toEqual(opened(DOC_KEY, DOC_FENCE.openId));
  const drive = Promise.withResolvers<{ rows: []; undo: null; redo: null }>();
  const reading = host.readRuntime.workspace!.timeline([], null, () => drive.promise);
  const toKey = `${DOC_KEY}-copy`;
  const toFence = { ...DOC_FENCE, keyEpoch: 2 };
  await host.sendFrame(({ documents: [doc] }) => ({
    documents: [{ ...doc, key: toKey, source: toKey, fence: toFence }],
    lineage: [
      {
        kind: "save-as",
        lineageId: "lineage-1",
        seq: 1,
        incarnationId: DOC_FENCE.incarnationId,
        fromKey: DOC_KEY,
        toKey,
        fromFence: DOC_FENCE,
        toFence,
      },
    ],
  }));
  await setTimeout(1_000);
  drive.resolve({ rows: [], undo: null, redo: null });
  await reading;
  await expect.poll(shell, soon).toEqual(opened(toKey, DOC_FENCE.openId));
}, 90_000);

test("a run of inventory changes and an inventory that cannot commit each ask for a bounded number of censuses", async () => {
  const { host, shell, settled } = await start(50);
  await expect.poll(shell, soon).toEqual(opened(DOC_KEY, DOC_FENCE.openId));
  let before = await settled();
  for (let epoch = 2; epoch < 32; epoch++) await host.reopenDocument(`open-b1-${epoch}`, epoch);
  await expect.poll(shell, soon).toEqual(opened(DOC_KEY, "open-b1-31"));
  expect((await settled()) - before).toBeLessThanOrEqual(31);

  before = await settled();
  await host.sendFrame(({ documents }) => ({
    documents,
    lineage: [
      {
        kind: "save-as",
        lineageId: "lineage-gap",
        seq: 5,
        incarnationId: DOC_FENCE.incarnationId,
        fromKey: DOC_KEY,
        toKey: `${DOC_KEY}-copy`,
        fromFence: DOC_FENCE,
        toFence: { ...DOC_FENCE, keyEpoch: 2 },
      },
    ],
  }));
  await expect
    .poll(shell, soon)
    .toMatchObject({ revits: expect.stringContaining("Could not commit document inventory") });
  expect((await settled()) - before).toBeLessThanOrEqual(2);
}, 90_000);

test("an edit inside a document starts a census", async () => {
  const { host, shell, censuses, settled } = await start(50);
  await expect.poll(shell, soon).toEqual(opened(DOC_KEY, DOC_FENCE.openId));
  const before = await settled();
  await host.emitDocumentChanged(2);
  await expect.poll(censuses).toBeGreaterThan(before);
}, 60_000);
