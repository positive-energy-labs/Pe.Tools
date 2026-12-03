import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { connect } from "./cdp.ts";

// A read-only observer for the owned headless browser. The driver operates Pea separately.
const [web, route, key, evidence] = process.argv.slice(2);
assert(web && route && key && evidence);
const address = new URL(route, web);
address.searchParams.set("target", key);
const page = await connect();

const subscriptions = new Set<string>();
const rosterReads = new Set<string>();
const inventory: boolean[] = [];
let loads = 0;
let wireError: unknown;
const visible: boolean[] = [];

function streamBuffer() {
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
      const event = JSON.parse(value) as {
        value?: {
          frames?: {
            domain: string;
            outcome?: { value?: { documents?: { key: string }[] } };
          }[];
        };
      };
      const documents = event.value?.frames?.find((frame) => frame.domain === "Inventory")?.outcome
        ?.value?.documents;
      if (documents) inventory.push(documents.some((document) => document.key === key));
    }
  };
}

const streams = new Map<string, (data: string) => void>();
page.onEvent((event) => {
  const p = event.params;
  if (event.method === "Page.loadEventFired") loads++;
  if (event.method === "Network.requestWillBeSent") {
    const url = new URL(p.request.url);
    if (url.pathname === "/pe/resources" && url.search.includes("shell"))
      rosterReads.add(p.requestId);
  }
  if (
    event.method === "Network.responseReceived" &&
    rosterReads.has(p.requestId) &&
    p.response.mimeType === "text/event-stream"
  ) {
    subscriptions.add(p.requestId);
    const consume = streamBuffer();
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

const hasChip = () =>
  page.evaluate(
    (documentKey) =>
      [...document.querySelectorAll("[data-bound-document] [data-list-trigger]")].some(
        (chip) =>
          chip.getClientRects().length > 0 &&
          chip.closest("[data-bound-document]")?.getAttribute("data-bound-document") ===
            documentKey,
      ),
    key,
  );
let initialRequests = 0;
let initialLoads = 0;
let changeStart = 0;
const inventoryChanges: boolean[] = [];
const expectChange = async (expected: boolean, label: string) => {
  await page.until(async () => (await hasChip()) === expected, `the document chip after ${label}`);
  await page.until(
    async () => inventory.length > changeStart && inventory.at(-1) === expected,
    `the pushed inventory after ${label}`,
  );
  assert(!wireError, String(wireError));
  changeStart = inventory.length;
  visible.push(expected);
  inventoryChanges.push(expected);
};
const input = createInterface({ input: process.stdin });
try {
  for await (const step of input) {
    if (step === "before") {
      await page.open(address.href);
      await page.until(hasChip, "the original live document chip");
      await page.until(async () => inventory.at(-1) === true, "the document on the shell stream");
      assert(!wireError, String(wireError));
      initialRequests = rosterReads.size;
      initialLoads = loads;
      visible.push(true);
    } else if (step === "arm-present" || step === "arm-absent") {
      const present = step === "arm-present";
      assert.equal(await hasChip(), present, "The document chip moved before dispatch");
      assert.equal(inventory.at(-1), present, "The inventory moved before dispatch");
      changeStart = inventory.length;
    } else if (step === "between") {
      await expectChange(false, "the setup close");
    } else if (step === "after-open") {
      await expectChange(true, "the reopen");
    } else if (step === "after-refusal") {
      assert(await hasChip(), "The stale close removed the document chip");
      assert(
        inventory.slice(changeStart).every((present) => present),
        "The stale close removed the document from the inventory",
      );
      visible.push(true);
      changeStart = inventory.length;
    } else if (step === "after-close") {
      await expectChange(false, "the live close");
      writeFileSync(
        join(evidence, "j1-subscription.json"),
        JSON.stringify({
          document: key,
          visible,
          subscriptions: subscriptions.size,
          inventoryChanges,
          rosterReadsAfterBaseline: rosterReads.size - initialRequests,
          reloadsAfterBaseline: loads - initialLoads,
        }),
      );
    } else throw Error("Unknown document witness step");
    console.log(step);
  }
} finally {
  input.close();
  await page.dump(evidence, "j1-final").catch(() => {});
  await page.close();
}
