import { expect, test } from "vite-plus/test";
import { getPeaCliCommandNames, runPeaMain } from "../src/cli.ts";

test("pea CLI exposes browser and prints its guide", async () => {
  expect(getPeaCliCommandNames()).toContain("browser");
  const chunks: string[] = [];
  const origWrite = process.stdout.write.bind(process.stdout);
  process.stdout.write = ((chunk: string | Uint8Array) => {
    chunks.push(typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8"));
    return true;
  }) as typeof process.stdout.write;
  try {
    await runPeaMain(["browser", "guide"]);
  } finally {
    process.stdout.write = origWrite;
  }
  const output = chunks.join("");
  expect(output).toContain("pea browser attach");
  expect(output).toContain("pea browser launch --visible --persistent");
});
