import { execFileSync, spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, beforeEach, expect, test } from "vite-plus/test";

const scripts = resolve(import.meta.dirname, "../../../scripts");
const module = (name: string) => JSON.stringify(pathToFileURL(join(scripts, name)).href);
const program = `
import { cleanCommit, reportLanding } from ${module("landing.ts")};
import { runStages } from ${module("stages.ts")};
const [checkout, stages] = [process.argv[1], JSON.parse(process.argv[2])];
const commit = cleanCommit(checkout);
const results = await runStages("verify:land", stages);
process.exitCode = reportLanding(checkout, commit, stages, results) ? 0 : 1;`;

const vitest = (parts: string) =>
  `\n\u001b[2m Test Files \u001b[22m \u001b[1m\u001b[32m5 passed\u001b[39m\u001b[22m\u001b[90m (5)\u001b[39m\n\u001b[2m      Tests \u001b[22m ${parts}\n\u001b[2m   Start at \u001b[22m 23:51:46\n`;
const vitestSkipped = vitest(
  "\u001b[1m\u001b[32m33 passed\u001b[39m\u001b[22m\u001b[2m | \u001b[22m\u001b[33m1 skipped\u001b[39m\u001b[90m (34)\u001b[39m",
);
const node = (tests: number, pass: number, skipped: number) =>
  `✔ one (2247.273162ms)\nℹ tests ${tests}\nℹ suites 0\nℹ pass ${pass}\nℹ fail 0\nℹ cancelled 0\nℹ skipped ${skipped}\nℹ todo 0\nℹ duration_ms 11335.189548\n`;
const dotnet =
  "Passed!  - Failed:     0, Passed:   507, Skipped:     2, Total:   509, Duration: 16 s - Pe.Shared.Portable.Tests.dll (net8.0)\n";
const dotnetFailed =
  "Failed!  - Failed:     2, Passed:   505, Skipped:     2, Total:   509, Duration: 16 s - Pe.Shared.Portable.Tests.dll (net8.0)\n";

let checkout: string;
let commit: string;
const git = (...args: string[]) =>
  execFileSync(
    "git",
    ["-C", checkout, "-c", "user.name=probe", "-c", "user.email=probe@example.com", ...args],
    { encoding: "utf8" },
  ).trim();

beforeEach(() => {
  checkout = mkdtempSync(join(tmpdir(), "pe-land-"));
  git("init", "-q");
  writeFileSync(join(checkout, "tracked.txt"), "committed\n");
  git("add", ".");
  git("commit", "-qm", "base");
  commit = git("rev-parse", "HEAD");
});
afterEach(() => rmSync(checkout, { recursive: true, force: true }));

const prints = (name: string, output: string, exit = 0, more = {}) => ({
  name,
  cwd: checkout,
  command: [
    process.execPath,
    "-e",
    "process.stdout.write(process.argv[1]); process.exitCode = Number(process.argv[2])",
    output,
    String(exit),
  ],
  ...more,
});
const suite = (name: string, output: string, exit = 0, summaries = 1) =>
  prints(name, output, exit, { summaries });

function land(...stages: object[]) {
  const run = spawnSync(
    process.execPath,
    ["--input-type=module", "-e", program, checkout, JSON.stringify(stages)],
    { encoding: "utf8", env: { ...process.env, CI: "" } },
  );
  const [log = "", summary = ""] = run.stdout.split("== verify:land: summary\n");
  return { exit: run.status, log, summary, refused: run.stderr };
}

test("every suite reports its commit and exact counts, and all green ends green", () => {
  const { exit, summary } = land(
    prints("lint", "Found 0 warnings\n"),
    suite("test @pe/browser", vitestSkipped),
    suite("node scripts", node(11, 10, 1)),
    suite("test Portable", dotnet),
    suite("test @pe/host", vitestSkipped + node(19, 19, 0), 0, 2),
  );
  expect(summary).toBe(
    [
      `GREEN  ${commit}  1 checks without test counts: lint`,
      `GREEN  ${commit}  test @pe/browser: 33 passed, 0 failed, 1 SKIPPED`,
      `GREEN  ${commit}  node scripts: 10 passed, 0 failed, 1 SKIPPED`,
      `GREEN  ${commit}  test Portable: 507 passed, 0 failed, 2 SKIPPED`,
      `GREEN  ${commit}  test @pe/host: 52 passed, 0 failed, 1 SKIPPED`,
      "",
      `== verify:land: GREEN, ${commit} is ready to land`,
      "",
    ].join("\n"),
  );
  expect(exit).toBe(0);
});

test.each<[string, string, number, number, string]>([
  ["a failure", dotnetFailed, 1, 1, "505 passed, 2 failed, 2 SKIPPED; the command failed"],
  ["a failure behind exit 0", dotnetFailed, 0, 1, "505 passed, 2 failed, 2 SKIPPED"],
  [
    "a crash after passing tests",
    vitestSkipped,
    1,
    1,
    "33 passed, 0 failed, 1 SKIPPED; the command failed",
  ],
  ["no summary", "all good\n", 0, 1, "no counts; NO READABLE COUNT: 0 of 1 test summaries found"],
  [
    "one summary of two",
    vitestSkipped,
    0,
    2,
    "33 passed, 0 failed, 1 SKIPPED; NO READABLE COUNT: 1 of 2 test summaries found",
  ],
  [
    "an unknown outcome",
    vitest("3 passed | 1 vanished (4)"),
    0,
    1,
    "3 passed, 0 failed, 0 skipped; NO READABLE COUNT: the parts do not add up to the total",
  ],
  ["zero tests", node(0, 0, 0), 0, 1, "0 passed, 0 failed, 0 skipped; NO TEST RAN"],
  [
    "only skipped tests",
    vitest("4 skipped (4)"),
    0,
    1,
    "0 passed, 0 failed, 4 SKIPPED; NO TEST RAN",
  ],
])("%s is red and named", (_, output, code, summaries, text) => {
  const { exit, summary } = land(
    suite("test @pe/browser", vitestSkipped),
    suite("broken", output, code, summaries),
  );
  expect(summary).toContain(`RED    ${commit}  broken: ${text}\n`);
  expect(summary).toContain(`RED, do not land ${commit}: broken\n`);
  expect(exit).toBe(1);
});

test("a failed web build keeps the browser suite from running", () => {
  const { exit, log, summary } = land(
    prints("build @pe/web", "vite: failed\n", 1),
    prints("@pe/host browser suite", vitestSkipped, 0, { needs: ["build @pe/web"], summaries: 1 }),
  );
  expect(log).toContain("not run after a red stage: @pe/host browser suite");
  expect(log).not.toContain("33 passed");
  expect(summary).toContain(`RED    ${commit}  build @pe/web: the command failed\n`);
  expect(summary).toContain("@pe/host browser suite: NOT RUN, an earlier stage is red\n");
  expect(summary).toContain(`do not land ${commit}: build @pe/web, @pe/host browser suite\n`);
  expect(exit).toBe(1);
});

test.each(["tracked.txt", "new.txt"])("an uncommitted %s refuses before any stage", (file) => {
  writeFileSync(join(checkout, file), "changed\n");
  const { exit, log, refused } = land(suite("test @pe/browser", vitestSkipped));
  expect(refused).toContain("REFUSED, nothing ran");
  expect(refused).toContain(file);
  expect(log).toBe("");
  expect(exit).toBe(1);
});

test.each<[string, string[], string]>([
  [
    "a changed file",
    [
      process.execPath,
      "--input-type=module",
      "-e",
      "import { writeFileSync } from 'node:fs'; writeFileSync('new.txt', 'changed\\n');",
    ],
    "files changed",
  ],
  [
    "a new commit",
    [
      "git",
      "-c",
      "user.name=probe",
      "-c",
      "user.email=probe@example.com",
      "commit",
      "-q",
      "--allow-empty",
      "-m",
      "later",
    ],
    "HEAD moved to",
  ],
])("%s during the run is red", (_, command, text) => {
  const { exit, summary } = land(suite("test @pe/browser", vitestSkipped), {
    name: "meddle",
    cwd: checkout,
    command,
  });
  expect(summary).toContain(`checkout: ${text}`);
  expect(summary).toContain(`RED, do not land ${commit}: checkout\n`);
  expect(exit).toBe(1);
});

test.skipIf(process.platform === "win32")(
  "a stopped run stops its stage and removes its logs",
  async () => {
    const temp = join(checkout, ".git/temp");
    mkdirSync(temp);
    const stage = {
      name: "sleeper",
      cwd: temp,
      command: ["sh", "-c", 'echo $$ > "$0"; exec sleep 60', join(checkout, ".git/pid")],
    };
    const run = spawn(
      process.execPath,
      ["--input-type=module", "-e", program, checkout, JSON.stringify([stage])],
      { env: { ...process.env, TMPDIR: temp }, stdio: "ignore" },
    );
    const pid = join(checkout, ".git/pid");
    await expect.poll(() => existsSync(pid) && readFileSync(pid, "utf8")).toMatch(/\d+\n/);
    expect(readdirSync(temp)).toEqual([expect.stringMatching(/^pe-stages-/)]);
    run.kill("SIGTERM");
    expect(await once(run, "exit")).toEqual([130, null]);
    expect(readdirSync(temp)).toEqual([]);
    const stopped = () => spawnSync("kill", ["-0", readFileSync(pid, "utf8").trim()]).status !== 0;
    await expect.poll(stopped).toBe(true);
  },
);
