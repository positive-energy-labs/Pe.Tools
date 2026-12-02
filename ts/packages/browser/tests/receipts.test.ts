import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { expect, test } from "vite-plus/test";
import { readClosingState, readSessionReceipt } from "../src/receipts.ts";

test("torn terminal and closing publications leave the valid fixture session readable", async () => {
  const dir = await mkdtemp(join(tmpdir(), "pe-browser-receipt-"));
  const file = join(dir, "session.json");
  const terminal = join(dir, "terminal.json");
  const closing = join(dir, "closing.json");
  try {
    const receipt = {
      info: {
        id: "fixture",
        receiptId: "fixture-id",
        custody: "owned",
        mode: "headless",
        endpoint: "ws://127.0.0.1:1234",
        temporaryProfile: true,
        receipt: file,
        createdAt: "2026-12-01T12:00:00.000Z",
      },
      token: "fake",
      controlPort: 1234,
      status: "active",
    };
    await writeFile(file, JSON.stringify(receipt));
    await writeFile(terminal, "{torn");
    await writeFile(closing, "{torn");
    expect(await readSessionReceipt(file)).toEqual(receipt);
    expect(await readClosingState(file)).toBeUndefined();
    expect(await readFile(terminal, "utf8")).toBe("{torn");
    expect(await readFile(closing, "utf8")).toBe("{torn");
    const incomplete = JSON.stringify({
      ...receipt,
      status: "closed",
      info: { id: "fixture", receiptId: "fixture-id" },
    });
    await writeFile(terminal, incomplete);
    expect(await readSessionReceipt(file)).toEqual(receipt);
    expect(await readFile(terminal, "utf8")).toBe(incomplete);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
