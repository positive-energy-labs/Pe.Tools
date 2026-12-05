import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { z } from "zod";
import {
  openFenceSchema,
  readingFrameSchema,
  readingKey,
  sameOpenFence,
  type OpenFence,
  shellTransferSchema,
} from "../../packages/agent-contracts/src/index.ts";
import { connect } from "./cdp.ts";

// This observer opens the picker in the owned browser. The driver operates Pea separately.
const [web, route, key, title, control, controlTitle, evidence] = process.argv.slice(2);
assert(web && route && key && title && control && controlTitle && evidence);
const address = new URL(route, web);
address.searchParams.set("target", key);
const page = await connect();

const subscriptions = new Set<string>();
const rosterReads = new Set<string>();
const explicitDocumentReads = new Set<string>();
const rawInventory: string[] = [];
const documentSchema = z.object({ key: z.string(), fence: openFenceSchema.nullable() });
const inventorySchema = z.object({
  documents: z.array(documentSchema),
  sessions: z.object({
    sessions: z.array(
      z.object({
        openDocuments: z
          .array(
            z.object({
              key: z.string().nullable(),
              fence: openFenceSchema.nullish(),
              isActive: z.boolean(),
            }),
          )
          .nullable(),
      }),
    ),
  }),
});
const shellKey = readingKey({ kind: "shell" });
const firstShell = new Map<string, ReturnType<typeof shellTransferSchema.parse>>();
const failedStreams = new Set<string>();
const inventory: z.infer<typeof inventorySchema>[] = [];
const openings: (OpenFence | null)[] = [];
const targetFence = (row = inventory.at(-1)) =>
  row?.documents.find((entry) => entry.key === key)?.fence ?? null;
const active = (row = inventory.at(-1)) =>
  row?.sessions.sessions
    .flatMap((entry) => entry.openDocuments ?? [])
    .find((entry) => entry.isActive && (entry.key === control || entry.key === key));
let originalControl: OpenFence | null = null;
const retainedControl = (row = inventory.at(-1)) => {
  const entry = active(row);
  return (
    entry?.key === control &&
    entry.fence &&
    originalControl &&
    sameOpenFence(entry.fence, originalControl)
  );
};
let loads = 0;
let wireError: unknown;
const visible: boolean[] = [];

function streamBuffer(requestId: string) {
  const decoder = new TextDecoder();
  let buffer = "";
  return (data: string) => {
    buffer += decoder.decode(Buffer.from(data, "base64"), { stream: true });
    const packets = buffer.split(/\r?\n\r?\n/);
    buffer = packets.pop() ?? "";
    for (const packet of packets) {
      const value = packet
        .split(/\r?\n/)
        .filter((line) => line.startsWith("data:"))
        .map((line) => line.slice(5).trimStart())
        .join("\n");
      if (!value) continue;
      const frame = readingFrameSchema.parse(JSON.parse(value));
      if (frame.kind !== "snapshot" || frame.key !== shellKey) continue;
      const transfer = shellTransferSchema.parse(frame.value);
      if (!firstShell.has(requestId)) firstShell.set(requestId, transfer);
      const cut = transfer.frames.find((entry) => entry.domain === "Inventory");
      if (!cut || cut.outcome.kind !== "success") continue;
      inventory.push(inventorySchema.parse(cut.outcome.value));
      rawInventory.push(value);
    }
  };
}

const streams = new Map<string, (data: string) => void>();
page.onEvent((event) => {
  const p = event.params;
  if (event.method === "Page.loadEventFired") loads++;
  if (event.method === "Network.loadingFailed" && subscriptions.has(p.requestId))
    failedStreams.add(p.requestId);
  if (event.method === "Network.requestWillBeSent") {
    const url = new URL(p.request.url);
    if (url.pathname === "/pe/resources" && url.search.includes("shell"))
      rosterReads.add(p.requestId);
    if (url.pathname === "/instances/readings" && url.searchParams.get("read") === "documents")
      explicitDocumentReads.add(p.requestId);
  }
  if (
    event.method === "Network.responseReceived" &&
    rosterReads.has(p.requestId) &&
    p.response.mimeType === "text/event-stream"
  ) {
    subscriptions.add(p.requestId);
    const consume = streamBuffer(p.requestId);
    const early: string[] = [];
    streams.set(p.requestId, (data) => early.push(data));
    void page
      .send("Network.streamResourceContent", { requestId: p.requestId })
      .then(({ bufferedData }) => {
        consume(bufferedData);
        for (const data of early) consume(data);
        streams.set(p.requestId, consume);
      })
      .catch((error) => {
        wireError = error;
      });
  }
  if (event.method === "Network.dataReceived" && p.data) {
    try {
      streams.get(p.requestId)?.(p.data);
    } catch (error) {
      wireError = error;
    }
  }
});

const pickerState = () =>
  page.evaluate(
    ({ target, kept }) => {
      const list = document.querySelector(
        `[role="listbox"][aria-label="Open documents, this window's first"]`,
      );
      const options = list ? [...list.querySelectorAll('[role="option"]')] : [];
      const labels = options
        .filter((row) => row.getClientRects().length > 0)
        .map((row) => row.textContent ?? "");
      return {
        target: labels.some((label) => label.includes(target)),
        control: labels.some((label) => label.includes(kept)),
      };
    },
    { target: title, kept: controlTitle },
  );
const pickerShows = async (present: boolean) => {
  const state = await pickerState();
  return state.control && state.target === present;
};
let initialRequests = 0;
let initialLoads = 0;
let changeStart = 0;
const inventoryChanges: boolean[] = [];
const expectChange = async (expected: boolean, label: string) => {
  await page.until(() => pickerShows(expected), `the document picker after ${label}`);
  await page.until(
    async () =>
      inventory.length > changeStart && !!targetFence() === expected && !!retainedControl(),
    `the pushed inventory after ${label}`,
  );
  assert(!wireError, String(wireError));
  changeStart = inventory.length;
  visible.push(expected);
  inventoryChanges.push(expected);
  openings.push(targetFence());
};
let reconnected: { requestId: string; sequence: number; controlFence: OpenFence } | null = null;
let readingsAfterReconnect = 0;
const setOffline = (offline: boolean) =>
  page.send("Network.emulateNetworkConditions", {
    offline,
    latency: 0,
    downloadThroughput: -1,
    uploadThroughput: -1,
  });
const input = createInterface({ input: process.stdin });
try {
  for await (const step of input) {
    if (step === "before") {
      await page.open(address.href);
      await page.click(/^(Document: .*; choose this window's document|Choose a document)$/);
      await page.until(() => pickerShows(true), "the original two entries in the document picker");
      await page.until(
        async () => !!targetFence() && active()?.key === control && !!active()?.fence,
        "the original opening and the active control on the shell stream",
      );
      openings.push(targetFence());
      originalControl = active()?.fence ?? null;
      assert(!wireError, String(wireError));
      initialRequests = rosterReads.size;
      initialLoads = loads;
      visible.push(true);
    } else if (step === "arm-present" || step === "arm-absent") {
      const present = step === "arm-present";
      assert(await pickerShows(present), "The document picker moved before dispatch");
      assert.equal(!!targetFence(), present, "The inventory moved before dispatch");
      assert(retainedControl(), "The control document is no longer active");
      changeStart = inventory.length;
    } else if (step === "between") {
      await expectChange(false, "the setup close");
    } else if (step === "after-open") {
      await expectChange(true, "the reopen");
    } else if (step === "after-refusal") {
      assert(await pickerShows(true), "The stale close changed the document picker");
      assert(
        inventory
          .slice(changeStart)
          .every(
            (row) => targetFence(row)?.openId === openings.at(-1)?.openId && retainedControl(row),
          ),
        "The stale close removed the document from the inventory",
      );
      visible.push(true);
      openings.push(targetFence());
      changeStart = inventory.length;
    } else if (step === "after-close") {
      await expectChange(false, "the live close");
      writeFileSync(
        join(evidence, "j1-subscription.json"),
        JSON.stringify({
          document: key,
          control,
          controlFence: originalControl,
          openedFences: openings,
          explicitDocumentReads: explicitDocumentReads.size,
          visible,
          subscriptions: subscriptions.size,
          inventoryChanges,
          rosterReadsAfterBaseline: rosterReads.size - initialRequests,
          reloadsAfterBaseline: loads - initialLoads,
        }),
      );
    } else if (step === "reconnect") {
      assert.equal(subscriptions.size, 1, "The picker lost its original subscription early");
      const [original] = subscriptions;
      assert(original);
      try {
        await setOffline(true);
        await page.until(
          async () => failedStreams.has(original),
          "the original shell stream to lose its connection",
        );
      } finally {
        await setOffline(false);
      }
      const replacement = await page.until(
        async () => [...firstShell.keys()].find((id) => id !== original),
        "the replacement shell subscription's first transfer",
        30_000,
      );
      const first = firstShell.get(replacement);
      assert.equal(first?.kind, "full", "The replacement stream must start with a full cut");
      const cut = first?.frames.find((entry) => entry.domain === "Inventory");
      assert(cut?.outcome.kind === "success");
      const restored = inventorySchema.parse(cut.outcome.value);
      assert(!targetFence(restored) && retainedControl(restored) && originalControl);
      assert(await pickerShows(false), "The reconnected picker did not retain only the control");
      assert(first);
      assert(!wireError, String(wireError));
      readingsAfterReconnect = rosterReads.size;
      reconnected = {
        requestId: replacement,
        sequence: first.sequence,
        controlFence: originalControl,
      };
    } else if (step === "after-reconnect-open") {
      await expectChange(true, "the open after reconnect");
      assert(reconnected && targetFence());
      writeFileSync(
        join(evidence, "j1-reconnect.json"),
        JSON.stringify({
          ...reconnected,
          firstTransfer: "full",
          rosterReadsAfterReconnect: rosterReads.size - readingsAfterReconnect,
          openedFence: targetFence(),
          explicitDocumentReads: explicitDocumentReads.size,
          subscriptions: subscriptions.size,
          reloadsAfterBaseline: loads - initialLoads,
        }),
      );
    } else throw Error("Unknown document witness step");
    console.log(step);
  }
} finally {
  input.close();
  writeFileSync(join(evidence, "j1-shell-inventory.jsonl"), rawInventory.join("\n") + "\n");
  await page.dump(evidence, "j1-final").catch(() => {});
  await page.close();
}
