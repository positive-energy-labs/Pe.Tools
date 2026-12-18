import { expect, test } from "vite-plus/test";
import { getPeaCliCommandNames, runPeaMain } from "../src/cli.ts";

test("pea CLI exposes browser and allows pea browser inside Pea's agent shell", async () => {
  expect(getPeaCliCommandNames()).toContain("browser");
  const prev = process.env.PE_AGENT_SHELL;
  const chunks: string[] = [];
  const origWrite = process.stdout.write.bind(process.stdout);
  process.env.PE_AGENT_SHELL = "t3";
  process.stdout.write = ((chunk: string | Uint8Array) => {
    chunks.push(typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8"));
    return true;
  }) as typeof process.stdout.write;
  try {
    await runPeaMain(["browser", "guide"]);
  } finally {
    process.stdout.write = origWrite;
    if (prev === undefined) delete process.env.PE_AGENT_SHELL;
    else process.env.PE_AGENT_SHELL = prev;
  }
  const output = chunks.join("");
  expect(output).toContain("pea browser attach --auto-connect");
  expect(output).toContain("pea browser launch --visible --persistent");
});
