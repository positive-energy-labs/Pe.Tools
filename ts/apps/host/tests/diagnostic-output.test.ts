import { credentialRegistry, diagnosticSecrets, reveal } from "@pe/host-contracts/credential-read";
import { redactDiagnosticLines } from "@pe/host-contracts/agent/diagnostic-redaction";
import { spawnSync } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "vite-plus/test";
import { mkdtempSync } from "../../../tests/isolated-home/storage.ts";
import { maskSerializedSecrets } from "../src/receipt-export.ts";

test("equal values keep independent owners and a delayed record masks both generations", () => {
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
  expect(diagnosticSecrets.current().has(value)).toBe(true);
  credentialRegistry.read("number", () => "98765432");
  const record = JSON.stringify({ [value]: [value, reveal(next), 98765432, 198765432, "done"] });
  for (const write of [maskSerializedSecrets, redactDiagnosticLines]) {
    const data = JSON.parse(write(record));
    expect(data["[redacted]"]).toEqual([
      "[redacted]",
      "[redacted]",
      "[redacted]",
      198765432,
      "done",
    ]);
  }
  for (const encoded of [
    encodeURIComponent(encodeURIComponent(value)),
    btoa(value),
    btoa("ab" + value + "cd"),
  ]) {
    const line = redactDiagnosticLines("start " + encoded + " done");
    expect(line).toContain("[redacted]");
    expect(line).not.toContain(encoded);
    expect(line).toMatch(/^start .* done$/);
  }
  credentialRegistry.release("first", next);
  credentialRegistry.release("number");
});

test("real console and rotated host log agree across split writes, release, PEM truncation and final flush", () => {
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
    registry.read("fixture", () => "fixture-old-plain");
    process.stdout.write("one fixture-old-");
    registry.read("fixture", () => "fixture-new-plain");
    process.stdout.write("plain fixture-new-plain\n");
    registry.read("multi", () => "first-half\nsecond-half");
    process.stderr.write("two first-half\nsec");
    registry.release("multi");
    process.stderr.write("ond-half\n");
    process.stdout.write("three " + " ".repeat(8200) + "-----BE");
    process.stdout.write("GIN PRIVATE KEY-----\n" + "hidden-body\n".repeat(80) + "-----END PRIVATE KEY-----\n");
    process.stderr.write("four sk-ant-planted1234");
    release();
    process.stdout.write("restored\n");
  `,
      root,
    ],
    { cwd: join(import.meta.dirname, ".."), encoding: "utf8" },
  );
  expect(child.status, child.stderr).toBe(0);
  expect(child.stdout).toMatch(/^one \[redacted\] \[redacted\]\nthree .*\[redacted\]\nrestored\n$/);
  expect(child.stderr).toBe("two [redacted]\nfour [redacted]\n");
  const lines = readFileSync(file, "utf8")
    .trimEnd()
    .split("\n")
    .map((line) => line.slice(25));
  expect(lines).toEqual([
    "one [redacted] [redacted]",
    "two [redacted]",
    child.stdout.split("\n")[1],
    "four [redacted]",
  ]);
  expect(readFileSync(join(root, "logs", "host.log.1.txt"), "utf8").trim()).toBe("previous");
});
