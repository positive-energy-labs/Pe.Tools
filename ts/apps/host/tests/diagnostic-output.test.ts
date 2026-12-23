import { credentialRegistry, diagnosticSecrets, reveal } from "@pe/host-contracts/credential-read";
import { redactDiagnosticText } from "@pe/host-contracts/agent/diagnostic-redaction";
import { spawnSync } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "vite-plus/test";
import { mkdtempSync } from "../../../tests/isolated-home/storage.ts";

test("equal credentials keep independent owners and only live values are scrubbed", () => {
  const value = 'fixture/"old\\value';
  const first = credentialRegistry.read("first", () => value);
  const second = credentialRegistry.read("second", () => value);
  const next = credentialRegistry.read("first", () => "fixture-new-value");
  credentialRegistry.release("first", first);
  expect(() => reveal(first)).toThrow(TypeError);
  expect(reveal(second)).toBe(value);
  expect(credentialRegistry.find(value)).toBe(second);
  expect(reveal(next)).toBe("fixture-new-value");
  credentialRegistry.release("second", second);
  expect(credentialRegistry.find(value)).toBeUndefined();
  expect(diagnosticSecrets.current().has(value)).toBe(false);
  expect(redactDiagnosticText("DESK-7 task-queue 98765432 fixture-new-value")).toBe(
    "DESK-7 task-queue 98765432 [redacted]",
  );
  credentialRegistry.release("first", next);
});

test("real console and rotated host log agree across split writes, rotation and final flush", () => {
  const root = mkdtempSync(join(tmpdir(), "pe-stdio-"));
  const file = join(root, "logs", "host.log.txt");
  mkdirSync(join(root, "logs"));
  writeFileSync(file, "previous".padEnd(5 * 1024 * 1024));
  const child = spawnSync(
    process.execPath,
    [
      "--import",
      "tsx",
      "--input-type=module",
      "-e",
      String.raw`
    import { captureInstalledConsole } from "./src/console-log.ts";
    import { credentialRegistry as registry } from "@pe/host-contracts/credential-read";
    const release = captureInstalledConsole(process.argv[1]);
    registry.read("fixture", () => "fixture-active-value");
    process.stdout.write("one fixture-active-");
    process.stdout.write("value ghp_test123\n");
    process.stderr.write("two Bear");
    process.stderr.write("er fixture\n");
    process.stderr.write("four sk-ant-planted1234");
    release();
    process.stdout.write("restored\n");
  `,
      root,
    ],
    { cwd: join(import.meta.dirname, ".."), encoding: "utf8" },
  );
  expect(child.status, child.stderr).toBe(0);
  expect(child.stdout).toMatch(/^one \[redacted\] \[redacted\]\nrestored\n$/);
  expect(child.stderr).toBe("two [redacted]\nfour [redacted]\n");
  const lines = readFileSync(file, "utf8")
    .trimEnd()
    .split("\n")
    .map((line) => line.slice(25));
  expect(lines).toEqual(["one [redacted] [redacted]", "two [redacted]", "four [redacted]"]);
  expect(readFileSync(join(root, "logs", "host.log.1.txt"), "utf8").trim()).toBe("previous");
});
