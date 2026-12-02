import { mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { spawn } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "vite-plus/test";
import { appendConsoleLog } from "../src/console-log.ts";

test("the first record after a torn host log is readable", () => {
  const dir = mkdtempSync(join(tmpdir(), "pe-console-torn-"));
  try {
    const file = join(dir, "host.log.txt");
    writeFileSync(file, 'Pea {"event":');
    appendConsoleLog(file, 'Pea {"event":"fixture"}\n');
    const next = readFileSync(file, "utf8").split("\n")[1];
    expect(JSON.parse(next?.slice("Pea ".length) ?? "")).toEqual({ event: "fixture" });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("installed console keeps bounded segments and intact Pea records through rollover", () => {
  const dir = mkdtempSync(join(tmpdir(), "pe-console-log-"));
  const file = join(dir, "host.log.txt");
  const limit = 5 * 1024 * 1024;
  const event = (id: number) => `Pea {"event":"canary","id":${id}}\n`;
  const filler = `${"a".repeat(limit - 128)}\n`;
  try {
    const oldWarning = "WARN inherited warning\n";
    writeFileSync(file, oldWarning + filler + filler + event(0));
    appendConsoleLog(file, event(1));
    expect(readFileSync(join(dir, "host.log.1.txt"), "utf8")).toBe(
      oldWarning + filler + filler + event(0),
    );
    for (let id = 2; id < 8; id++) appendConsoleLog(file, filler + event(id));
    const files = readdirSync(dir);
    expect(files.sort()).toEqual([
      "host.log.1.txt",
      "host.log.2.txt",
      "host.log.3.txt",
      "host.log.txt",
    ]);
    expect(files.every((name) => statSync(join(dir, name)).size <= limit)).toBe(true);
    expect(
      files
        .flatMap((name) => readFileSync(join(dir, name), "utf8").match(/^Pea .+\n/gm) ?? [])
        .sort(),
    ).toEqual([4, 5, 6, 7].map(event));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test.skipIf(process.platform !== "win32")(
  "a held archive leaves ERROR and WARN in the current log until rotation can retry",
  async () => {
    const dir = mkdtempSync(join(tmpdir(), "pe-locked-console-"));
    const file = join(dir, "host.log.txt");
    const archive = join(dir, "host.log.1.txt");
    writeFileSync(file, "p".repeat(5 * 1024 * 1024) + "\n");
    writeFileSync(archive, "WARN archived\n");
    writeFileSync(join(dir, "host.log.2.txt"), "WARN second-oldest\n");
    writeFileSync(join(dir, "host.log.3.txt"), "WARN oldest\n");
    const held = spawn(
      "powershell.exe",
      [
        "-NoProfile",
        "-Command",
        '$f=[IO.File]::Open($env:PE_LOG_FIXTURE,"Open","Read","None");try{[Console]::WriteLine("LOCKED");[Console]::ReadLine() | Out-Null}finally{$f.Dispose()}',
      ],
      {
        env: { ...process.env, PE_LOG_FIXTURE: archive },
        windowsHide: true,
        stdio: ["pipe", "pipe", "ignore"],
      },
    );
    const exited = new Promise<void>((resolve) => held.once("close", () => resolve()));
    try {
      await new Promise<void>((resolve, reject) => {
        held.once("error", reject);
        held.once("exit", () => reject(Error("Lock fixture exited")));
        held.stdout.once("data", (bytes) =>
          bytes.toString().includes("LOCKED") ? resolve() : reject(Error("Could not lock archive")),
        );
      });
      appendConsoleLog(file, "ERROR while held\n");
      appendConsoleLog(file, "WARN while held\n");
      expect(readFileSync(file, "utf8")).toMatch(/ERROR while held\nWARN while held\n$/);
      expect(readFileSync(join(dir, "host.log.2.txt"), "utf8")).toBe("WARN second-oldest\n");
      expect(readFileSync(join(dir, "host.log.3.txt"), "utf8")).toBe("WARN oldest\n");
      held.stdin.end("\n");
      await exited;
      appendConsoleLog(file, "WARN after release\n");
      expect(readFileSync(file, "utf8")).toBe("WARN after release\n");
      expect(readFileSync(archive, "utf8")).toMatch(/ERROR while held\nWARN while held\n$/);
      expect(readFileSync(join(dir, "host.log.2.txt"), "utf8")).toBe("WARN archived\n");
      expect(readFileSync(join(dir, "host.log.3.txt"), "utf8")).toBe("WARN second-oldest\n");
    } finally {
      if (held.exitCode === null) held.kill();
      await exited;
      rmSync(dir, { recursive: true, force: true });
    }
  },
);
