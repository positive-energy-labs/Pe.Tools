import { execFileSync, spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { text } from "node:stream/consumers";
import { expect, onTestFinished, test } from "vite-plus/test";

const vp = join(import.meta.dirname, "../node_modules/vite-plus/bin/vp");
const config = join(import.meta.dirname, "sample/vite.config.ts");

async function run(words: string[], env: NodeJS.ProcessEnv = {}) {
  const file = join(mkdtempSync(join(tmpdir(), "pe-proof-")), "result.jsonl");
  const child = spawn(process.execPath, [vp, "test", "run", "--config", config, ...words], {
    env: { ...process.env, JOB_ENDS: undefined, JOB_RESULT_FILE: file, ...env },
    stdio: ["ignore", "pipe", "pipe"],
  });
  const [out, err, [code]] = await Promise.all([
    text(child.stdout),
    text(child.stderr),
    once(child, "exit"),
  ]);
  const lines = existsSync(file) ? readFileSync(file, "utf8").trim().split("\n") : [];
  const rows = new Map(lines.map((line) => JSON.parse(line)).map((row) => [row.check, row]));
  return { code, out, err, rows };
}

test.concurrent("a passing proof exits 0 and leaves one PASS line", async () => {
  const { code, rows } = await run(["passes"]);
  expect(code).toBe(0);
  expect([...rows.values()]).toEqual([
    expect.objectContaining({
      verdict: "PASS",
      proofInputs: [
        "ts/tests/proofs/tests/sample/passes.proof.ts",
        "ts/tests/proofs/src",
        "ts/tests/proofs/vite.config.ts",
      ],
      outcome: "passed",
      teardown: "clean",
      commit: expect.stringMatching(/^[0-9a-f]{40}$/),
      host: expect.any(String),
      checkout: expect.any(String),
    }),
  ]);
  const { runDir } = [...rows.values()][0];
  expect(JSON.parse(readFileSync(join(runDir, "result.json"), "utf8")).verdict).toBe("PASS");
});

test.concurrent("a proof logs revit match and prepare, setup, and proof seconds", async () => {
  const { code, out, rows } = await run(["timing"], { PE_PROOF_PREPARE_SECONDS: "12.5" });
  expect(code).toBe(0);
  const row = rows.get("records revit match and phase timings");
  expect(row).toMatchObject({
    verdict: "PASS",
    revit: "reused",
    prepareSeconds: 12.5,
  });
  expect(row.setupSeconds).toBeGreaterThanOrEqual(0.03);
  expect(row.proofSeconds).toBeGreaterThanOrEqual(0.03);
  expect(out).toMatch(
    /^OUTCOME revit=reused prepare=12\.5s setup=\d+(?:\.\d+)?s proof=\d+(?:\.\d+)?s$/m,
  );
  const saved = JSON.parse(readFileSync(join(row.runDir, "result.json"), "utf8"));
  expect(saved).toMatchObject({
    revit: "reused",
    prepareSeconds: 12.5,
    setupSeconds: row.setupSeconds,
    proofSeconds: row.proofSeconds,
  });
});

test.concurrent("a hold exits 0 on expected edits, fails on unannounced edits and other failures", async () => {
  const [unannounced, expected, wrongDoc, dirtyCleanup] = await Promise.all([
    run(["hold-edits", "-t", "^edited model$"]),
    run(["hold-edits", "-t", "^edited model$"], { PE_HOLD_EXPECT_EDITS: "1" }),
    run(["hold-edits", "-t", "wrong document"], { PE_HOLD_EXPECT_EDITS: "1" }),
    run(["hold-edits", "-t", "cleanup failure"], { PE_HOLD_EXPECT_EDITS: "1" }),
  ]);
  expect(unannounced.code).toBe(1);
  expect(unannounced.rows.get("edited model")).toMatchObject({
    verdict: "FAIL",
    outcome: "assertion-failed",
  });
  expect(expected.code).toBe(0);
  expect(expected.rows.get("edited model")).toMatchObject({
    verdict: "PASS",
    outcome: "passed",
    teardown: "clean",
  });
  expect(wrongDoc.code).toBe(1);
  expect(wrongDoc.rows.get("edited model with wrong document")).toMatchObject({
    verdict: "FAIL",
    outcome: "assertion-failed",
  });
  expect(dirtyCleanup.code).toBe(1);
  expect(dirtyCleanup.rows.get("edited model with cleanup failure")).toMatchObject({
    verdict: "FAIL",
    teardown: "failed",
  });
});

test.concurrent("each way to end has its own name, and keeps both errors", async () => {
  const { code, out, rows } = await run(["endings"]);
  expect(code).toBe(1);
  const told = Object.fromEntries(
    [...rows].map(([name, { verdict, outcome, teardown }]) => [name, [verdict, outcome, teardown]]),
  );
  expect(told).toEqual({
    "wrong product": ["FAIL", "assertion-failed", "clean"],
    "independent faults": ["FAIL", "assertion-failed", "clean"],
    "unsafe to continue": ["FAIL", "assertion-failed", "clean"],
    "late product": ["FAIL", "assertion-failed", "clean"],
    "wrong probe": ["FAIL", "probe-error", "clean"],
    "says nothing": ["FAIL", "probe-error", "clean"],
    "no machine": ["FAIL", "infrastructure-error", "clean"],
    "good but dirty": ["FAIL", "passed", "failed"],
    "bad and dirty": ["FAIL", "assertion-failed", "failed"],
    hangs: ["FAIL", "cancelled", "failed"],
    "Revit went while the proof waited": ["FAIL", "assertion-failed", "clean"],
    "Revit went and broke the proof": ["FAIL", "assertion-failed", "clean"],
    "page threw": ["FAIL", "assertion-failed", "clean"],
  });
  expect(rows.get("wrong probe").error).toBe("no such thing\nthe reason under it");
  expect(rows.get("independent faults").error).toMatch(/catalog.*\ntelemetry/);
  expect(rows.get("unsafe to continue").error).toMatch(/catalog.*\nrollback/);
  expect(rows.get("unsafe to continue").error).not.toContain("unreachable");
  expect(rows.get("bad and dirty")).toMatchObject({
    error: expect.stringContaining("expected 1 to be 2"),
    cleanupError: "the second thing closes: it would not close",
  });
  expect(out.match(/closed first thing/g)).toHaveLength(3);
});

test.concurrent("busy exits 75 through the test runner", async () => {
  const { code, out, rows } = await run(["busy"]);
  expect([code, rows.size]).toEqual([75, 0]);
  const { runDir } = /^FAIL deferred waits (?<runDir>.+)$/m.exec(out)!.groups!;
  expect(JSON.parse(readFileSync(join(runDir!.trim(), "result.json"), "utf8"))).toMatchObject({
    outcome: "deferred",
    teardown: "clean",
  });
});

test.concurrent("busy with a failed cleanup is a failure, alone or beside a clean one", async () => {
  const [alone, beside] = await Promise.all([
    run(["dirty-deferred"]),
    run(["dirty-deferred", "busy"]),
  ]);
  expect([alone.code, alone.rows.size]).toEqual([1, 1]);
  expect([beside.code, beside.rows.size]).toEqual([1, 3]);
  expect(beside.rows.get("busy with a failed cleanup")).toMatchObject({
    outcome: "deferred",
    teardown: "failed",
    cleanupError: expect.stringContaining("private folder removed"),
  });
});

test.concurrent("busy next to a real failure is a failure", async () => {
  expect((await run(["busy", "endings", "-t", "waits$|wrong product"])).code).toBe(1);
});

test.concurrent("a skip, an expected failure and a bare test never pass", async () => {
  const { code, rows } = await run(["dodges"]);
  expect(code).toBe(1);
  expect(rows.get("runs").verdict).toBe("PASS");
  for (const name of ["skipped", "known fault", "not a proof"])
    expect(rows.get(name).verdict, name).toBe("FAIL");
});

test.concurrent("a filter picks one proof, and one that matches nothing fails", async () => {
  const [one, none, file] = await Promise.all([
    run(["dodges", "-t", "runs"]),
    run(["dodges", "-t", "nosuch"]),
    run(["nosuch"]),
  ]);
  expect([one.code, [...one.rows.keys()]]).toEqual([0, ["runs"]]);
  expect([none.code, none.rows.size]).toEqual([1, 0]);
  expect(file.code).toBe(1);
});

test.concurrent("a job about to end stops the proof and still cleans up", async () => {
  const { code, rows } = await run(["endings", "-t", "hangs", "--testTimeout", "60000"], {
    JOB_ENDS: String(Date.now() / 1000 + 121),
  });
  expect(code).toBe(1);
  expect(rows.get("hangs")).toMatchObject({
    outcome: "cancelled",
    error: "The job reached its time limit.",
    teardown: "failed",
  });
});

test.runIf(process.platform !== "win32")(
  "dispatch pins a clean commit and claims the selected proof's resources",
  async () => {
    const root = mkdtempSync(join(tmpdir(), "pe-dispatch-"));
    onTestFinished(() => rmSync(root, { recursive: true, force: true }));
    const git = (...args: string[]) =>
      execFileSync("git", args, { cwd: root, encoding: "utf8" }).trim();
    git("init", "-q");
    git("config", "user.name", "Test");
    git("config", "user.email", "test@example.com");
    git("commit", "--no-gpg-sign", "-qm", "base", "--allow-empty");
    const ref = git("rev-parse", "HEAD");
    const run = (...args: string[]) =>
      spawnSync(process.execPath, args, {
        cwd: join(import.meta.dirname, ".."),
        env: { ...process.env, GIT_DIR: join(root, ".git"), GIT_WORK_TREE: root },
        encoding: "utf8",
      });
    const request = (...args: string[]) => {
      const { status, stdout, stderr } = run(...args);
      expect(status, stderr + stdout).toBe(5);
      const lines = stdout.split("\n").filter((line) => line.startsWith("NEEDS "));
      expect(lines).toHaveLength(1);
      const payload = JSON.parse(lines[0]!.slice(6));
      expect(payload.ref).toBe(ref);
      return payload;
    };
    const proof = (...words: string[]) => request(vp, "test", "run", ...words);
    const seat = "windows-desk:revit";
    const foreground = [seat, "windows-desk:screen"];
    expect(proof("pods", "-t", "windowless")).toEqual({
      capability: "revit",
      ref,
      resources: [seat],
      argv: [
        "pnpm",
        "--dir",
        "ts/tests/proofs",
        "exec",
        "vp",
        "test",
        "run",
        "pods",
        "-t",
        "windowless",
      ],
    });
    expect(proof("pods", "-t", "on screen").resources).toEqual(foreground);
    expect(proof("fixture", "windows", "--reporter=default").resources).toEqual(foreground);
    expect(proof("rooms").resources).toEqual([seat]);
    expect(proof().resources).toEqual(foreground);
    expect(request(vp, "test", "screen.proof.ts", "--run").argv.slice(-2)).toEqual([
      "run",
      "screen.proof.ts",
    ]);
    expect(proof("houses.proof.ts", "-t", "private-alias").resources).toEqual([seat]);
    expect(request("../../scripts/windows-tests.ts")).toEqual({
      capability: "windows",
      ref,
      resources: ["none"],
      argv: ["node", "ts/scripts/windows-tests.ts"],
    });
    const installer = "../../scripts/prove-installer.ts";
    expect(request(installer, "lifecycle").resources).toEqual(["windows-desk:installed-msi"]);
    expect(request(installer, "pack").resources).toEqual(["none"]);
    expect(request(installer, "hold").resources).toEqual([seat, "windows-desk:installed-msi"]);
    expect(request(installer, "hold", "--expect-edits")).toMatchObject({
      resources: [seat, "windows-desk:installed-msi"],
      argv: ["node", "ts/scripts/prove-installer.ts", "hold", "--expect-edits"],
    });
    expect(run(installer, "pack", "--expect-edits").status).toBe(1);
    expect(run(installer, "install", "--throwaway-machine").status).toBe(1);
    expect(request(installer, "revit")).toMatchObject({ capability: "windows", resources: [seat] });
    const edit = join(root, "edit");
    writeFileSync(edit, "new");
    const refused = (...args: string[]) => {
      const { status, stdout, stderr } = run(...args);
      expect(status).toBe(1);
      expect(stdout).not.toContain("NEEDS ");
      expect(stderr).toContain("Commit your changes");
    };
    refused(vp, "test", "run", "screen");
    git("add", "edit");
    refused(installer, "pack");
    git("commit", "--no-gpg-sign", "-qm", "next");
    writeFileSync(edit, "changed");
    refused("../../scripts/windows-tests.ts");
  },
  90_000,
);

test.concurrent("a proof that did not pass keeps the log and the runs of its Host", async () => {
  const { rows } = await run(["hosts"]);
  const at = (state: string) =>
    `(select created_ms from host_fact where payload_json ->> '$.receipt.id' = command.id
      and payload_json ->> '$.receipt.state' = '${state}')`;
  const ran = `select key, state, created_ms = ${at("running")} as started,
    ${at("succeeded")} between created_ms and updated_ms as ended from command`;
  const kept = [...rows].map(([name, { outcome, teardown, runDir }]) => {
    const files = readdirSync(runDir, { recursive: true, encoding: "utf8" });
    const database = files.find((file) => basename(file) === "pe.db");
    const runs = database ? new DatabaseSync(join(runDir, database)).prepare(ran).all() : [];
    const hosts = files.filter((file) => basename(dirname(dirname(file))) === "hosts");
    return [name, outcome, teardown, hosts.map((file) => basename(file)).sort(), runs];
  });
  const action = { key: "decisions.record", state: "succeeded", started: 1, ended: 1 };
  const all = [["host.log", "pe.db"], [action]];
  expect(kept).toEqual([
    ["acts and passes", "passed", "clean", [], []],
    ["acts and fails", "assertion-failed", "clean", ...all],
    ["acts and hangs", "cancelled", "clean", ...all],
    ["acts and leaves dirt", "passed", "failed", ...all],
  ]);
}, 120_000);
