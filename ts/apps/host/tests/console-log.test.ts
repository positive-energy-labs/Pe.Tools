import { mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "vite-plus/test";
import { appendConsoleLog } from "../src/console-log.ts";

test("installed console keeps bounded segments and intact Pea records through rollover", () => {
  const dir = mkdtempSync(join(tmpdir(), "pe-console-log-"));
  const file = join(dir, "host.log.txt");
  const limit = 5 * 1024 * 1024;
  const event = (id: number) => `Pea {"event":"canary","id":${id}}\n`;
  const filler = `${"a".repeat(limit - 128)}\n`;
  try {
    writeFileSync(file, filler + filler + event(0));
    appendConsoleLog(file, event(1));
    expect(readFileSync(file, "utf8")).toContain(event(0));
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
