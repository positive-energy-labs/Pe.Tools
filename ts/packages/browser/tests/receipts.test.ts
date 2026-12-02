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
      info: { id: "fixture", receiptId: "fixture-id", custody: "owned" },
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
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
