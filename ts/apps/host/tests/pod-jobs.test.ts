import { stateTree } from "@pe/host-contracts/node/service-identity";
import { openPeDb } from "@pe/host-internal/sqlite";
import { createHmac } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, test } from "vite-plus/test";
import { readObserved } from "../src/observed.ts";
import { listPackages } from "../src/pod-index.ts";
import { atDue, createPodJobs, localDayKey, verifyWebhookAuth } from "../src/pod-jobs.ts";

const temp: string[] = [];
const cleanups: (() => void)[] = [];
const scratch = (prefix: string) => {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  temp.push(dir);
  return dir;
};
afterEach(() => {
  for (const cleanup of cleanups.splice(0)) cleanup();
  for (const dir of temp.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const until = async (what: string, check: () => unknown | Promise<unknown>) => {
  for (let tries = 0; tries < 400; tries++) {
    if (await check()) return;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw Error(`Timed out waiting for ${what}`);
};

function writePod(root: string, id: string, entrypoints: unknown[], files: Record<string, string>) {
  mkdirSync(join(root, id, "jobs"), { recursive: true });
  for (const [path, text] of Object.entries(files)) writeFileSync(join(root, id, path), text);
  writeFileSync(
    join(root, id, "pod.json"),
    JSON.stringify({ schemaVersion: 2, id, name: id, version: "1", entrypoints }),
  );
}

function jobsOver(root: string, machine = stateTree(scratch("pe-jobs-state-"))) {
  const db = openPeDb(join(scratch("pe-jobs-db-"), "pe.db"));
  const make = () =>
    createPodJobs({
      db,
      machine,
      origin: () => "http://127.0.0.1:1",
      loadPackages: async () => (await listPackages({ podsRoots: root })).packages,
      runThread: async () => {
        throw Error("No job here wakes Pea.");
      },
    });
  const jobs = make();
  const stop = jobs.start();
  cleanups.push(() => {
    stop();
    db.close();
  });
  return { db, jobs, machine, stop, again: make };
}

const day = (from: Date, days: number, hour: number, minute = 0) =>
  new Date(from.getFullYear(), from.getMonth(), from.getDate() + days, hour, minute);

test("a fixed time is made up late across days, skipped when asked, and never runs for a time before the job existed", () => {
  const monday = new Date(2026, 11, 28);
  const weekly = { time: "07:00", weekdays: [1] };
  const seen = { since: day(monday, -3, 12).getTime(), slot: null };

  expect(atDue(weekly, day(monday, 0, 6, 59), seen)).toEqual({ due: false, missed: null });
  expect(atDue(weekly, day(monday, 0, 7, 5), seen)).toEqual({
    due: true,
    dayKey: "2026-12-28",
    catchUp: false,
  });
  expect(atDue(weekly, day(monday, 2, 9), seen)).toEqual({
    due: true,
    dayKey: "2026-12-28",
    catchUp: true,
  });
  expect(atDue(weekly, day(monday, 2, 9), { ...seen, slot: "2026-12-28" })).toEqual({
    due: false,
    missed: null,
  });
  expect(atDue({ ...weekly, catchUp: false }, day(monday, 2, 9), seen)).toEqual({
    due: false,
    missed: day(monday, 0, 7).getTime(),
  });
  expect(
    atDue(weekly, day(monday, 2, 9), { since: day(monday, 1, 8).getTime(), slot: null }),
  ).toEqual({ due: false, missed: null });
  expect(localDayKey(day(monday, 0, 7))).toBe("2026-12-28");
});

test("a webhook caller proves itself with the token or with a signature of the body", () => {
  const body = Buffer.from('{"hello":"world"}');
  expect(verifyWebhookAuth("secret", { authorization: "Bearer secret" }, body)).toBe(true);
  expect(verifyWebhookAuth("secret", { authorization: "Bearer wrong" }, body)).toBe(false);
  const sig = createHmac("sha256", "secret").update(body).digest("hex");
  expect(verifyWebhookAuth("secret", { "x-pe-signature-256": `sha256=${sig}` }, body)).toBe(true);
  expect(verifyWebhookAuth("secret", { "x-pe-signature-256": "sha256=deadbeef" }, body)).toBe(
    false,
  );
});

test("one mistake in pod.json is named and costs only itself: the Pod's other scripts and its skill stay", async () => {
  const root = scratch("pe-jobs-mistake-");
  writePod(
    root,
    "firm-rules",
    [
      { sourcePath: "jobs/good.ts", everyMinutes: 5 },
      { sourcePath: "jobs/typo.ts", at: { time: "7am" } },
      { sourcePath: "jobs/gone.ts" },
    ],
    { "jobs/good.ts": "", "jobs/typo.ts": "" },
  );
  mkdirSync(join(root, "firm-rules", "skills", "rules"), { recursive: true });
  writeFileSync(
    join(root, "firm-rules", "skills", "rules", "SKILL.md"),
    "---\nname: rules\ndescription: How this firm sizes things\n---\n",
  );
  const manifest = join(root, "firm-rules", "pod.json");
  writeFileSync(
    manifest,
    JSON.stringify({ ...JSON.parse(readFileSync(manifest, "utf8")), cells: { "bad name": {} } }),
  );
  const [pod] = (await listPackages({ podsRoots: root })).packages;
  expect(pod?.diagnostics.map((d) => [d.code, d.severity])).toEqual([
    ["InvalidEntrypoint", "warning"],
    ["MissingEntrypoint", "warning"],
    ["InvalidCell", "warning"],
  ]);
  expect(pod?.contributions.map((c) => c.key).sort()).toEqual([
    "script:@firm-rules/jobs/good.ts",
    "skill:@firm-rules/skills/rules",
  ]);
});

test("pod.json admits triggers on TypeScript entrypoints only, and no longer knows home.changed", async () => {
  const root = scratch("pe-jobs-manifest-");
  writePod(
    root,
    "good",
    [
      {
        sourcePath: "jobs/watch.ts",
        at: { time: "17:00", weekdays: [1, 2, 3, 4, 5], catchUp: false },
        on: ["revit.sync", "webhook"],
        scope: "firm",
      },
    ],
    { "jobs/watch.ts": "" },
  );
  writePod(root, "csharp", [{ sourcePath: "jobs/Audit.cs", on: ["revit.sync"] }], {
    "jobs/Audit.cs": "",
  });
  writePod(root, "stale", [{ sourcePath: "jobs/watch.ts", on: ["home.changed"] }], {
    "jobs/watch.ts": "",
  });
  const byId = Object.fromEntries(
    (await listPackages({ podsRoots: root })).packages.map((each) => [each.id, each]),
  );
  expect(byId.good?.entrypoints[0]).toMatchObject({
    at: { time: "17:00", weekdays: [1, 2, 3, 4, 5], catchUp: false },
    on: ["revit.sync", "webhook"],
    scope: "firm",
  });
  for (const id of ["csharp", "stale"]) {
    expect(byId[id]?.entrypoints).toHaveLength(0);
    expect(byId[id]?.diagnostics.some((d) => d.code === "InvalidEntrypoint")).toBe(true);
  }
});

test("jobs run real scripts on a clock and on events, keep the last result, and can be seen, run by hand, paused and stopped", async () => {
  const root = scratch("pe-jobs-pods-");
  writePod(
    root,
    "print-check",
    [
      { sourcePath: "jobs/check.ts", name: "Check the print set", at: { time: "17:00" } },
      { sourcePath: "jobs/broken.ts", everyMinutes: 5 },
      { sourcePath: "jobs/after-sync.ts", on: ["revit.sync"], scope: "firm" },
      { sourcePath: "jobs/typo.ts", at: { time: "7am" } },
    ],
    {
      "jobs/check.ts":
        'const input = JSON.parse(process.argv[2] ?? "{}");\nconsole.log(JSON.stringify({ checked: 12, wrong: ["M-201 has no revision"], input }));\n',
      "jobs/broken.ts": 'console.error("print set folder is missing");\nprocess.exit(3);\n',
      "jobs/after-sync.ts":
        'console.log("started " + process.argv[2]);\nsetTimeout(() => {}, 60_000);\n',
      "jobs/typo.ts": "",
    },
  );
  const { db, jobs, again } = jobsOver(root);
  const row = async (id: string) =>
    (await jobs.list()).jobs.find((each) => each.job === `print-check/jobs/${id}.ts`)!;
  const settled = (id: string) =>
    until(`${id} to finish`, async () => (await row(id)).last?.status !== "running");

  const first = await jobs.list("print-check");
  expect(first.problems).toEqual([
    { pod: "print-check", message: expect.stringContaining("pod.json") },
  ]);
  expect(first.jobs.map((each) => [each.job, each.when, each.runsOnItsOwn, each.last])).toEqual([
    [
      "print-check/jobs/check.ts",
      "every day at 17:00 (made up late when this computer was off or asleep then)",
      true,
      null,
    ],
    ["print-check/jobs/broken.ts", "every 5 minutes", true, null],
    ["print-check/jobs/after-sync.ts", "when a Revit model is synchronized", false, null],
  ]);
  expect(first.jobs[2]?.why).toContain('pod.jobs.set { runner: ["firm"] }');
  expect(first.jobs[0]?.script).toBe("script:@print-check/jobs/check.ts");

  const tomorrow = day(new Date(), 1, 17, 5);
  await jobs.tickNow(tomorrow);
  await settled("check");
  await settled("broken");
  const check = await row("check");
  expect(check.last).toMatchObject({ trigger: "at", status: "succeeded", error: null });
  expect(JSON.parse(check.last!.output)).toEqual({
    checked: 12,
    wrong: ["M-201 has no revision"],
    input: { trigger: "at", dayKey: localDayKey(tomorrow), catchUp: false },
  });
  expect((await row("broken")).last).toMatchObject({
    trigger: "wake",
    status: "failed",
    error: "exited 3: print set folder is missing",
  });

  await jobs.tickNow(day(tomorrow, 0, 17, 6));
  expect((await row("check")).last?.at).toBe(check.last?.at);

  await jobs.tickNow(day(tomorrow, 2, 9));
  await until("the missed day to be made up", async () =>
    (await row("check")).last?.output.includes(`"catchUp":true`),
  );
  expect(JSON.parse((await row("check")).last!.output).input).toEqual({
    trigger: "at",
    dayKey: localDayKey(day(tomorrow, 1, 17)),
    catchUp: true,
  });

  await settled("broken");
  const retried = await jobs.run("print-check/jobs/broken.ts", { again: true });
  expect(retried).toMatchObject({
    started: true,
    job: { last: { trigger: "manual", status: "failed" } },
  });

  const observed = readObserved(db.db, 0, Date.now() + 60_000, Date.now() + 60_000).rows.filter(
    (each) => each.from === "pod-automations",
  );
  expect(observed.filter((each) => each.kind === "automation.run")).toHaveLength(2);
  expect(observed.filter((each) => each.kind === "automation.failed").length).toBeGreaterThan(1);

  jobs.emitEvent({ kind: "revit.sync", detail: { document: "model-a" } });
  await new Promise((resolve) => setTimeout(resolve, 150));
  expect((await row("after-sync")).last).toBeNull();

  expect(await jobs.set({ runner: ["firm"] })).toEqual({ runner: ["firm"] });
  jobs.emitEvent({ kind: "revit.sync", detail: { document: "model-a" } });
  await until("the sync job to print", async () =>
    (await row("after-sync")).last?.output.startsWith("started"),
  );
  expect((await row("after-sync")).last?.status).toBe("running");
  expect((await row("after-sync")).runsOnItsOwn).toBe(true);
  expect((await again().list()).jobs[2]?.last).toMatchObject({
    status: "failed",
    error: "Pe stopped before this run finished.",
  });

  const paused = await jobs.set({ job: "print-check/jobs/after-sync.ts", on: false });
  expect(paused.job).toMatchObject({
    on: false,
    runsOnItsOwn: false,
    why: expect.stringContaining("on: true"),
    last: { trigger: "revit.sync", status: "failed", error: "stopped" },
  });
  expect(paused.job?.last?.output).toBe('started {"trigger":"revit.sync","document":"model-a"}');
  jobs.emitEvent({ kind: "revit.sync", detail: { document: "model-a" } });
  await new Promise((resolve) => setTimeout(resolve, 150));
  expect((await row("after-sync")).last?.at).toBe(paused.job?.last?.at);

  await expect(jobs.run("print-check/jobs/nope.ts")).rejects.toThrow("pod.jobs lists every job");
  await expect(
    jobs.set({ job: "print-check/jobs/check.ts", newWebhookToken: true }),
  ).rejects.toThrow('Add "webhook"');
}, 60_000);

test("a job's web address refuses until it has a token, then starts the job with the body it was sent", async () => {
  const root = scratch("pe-jobs-hook-");
  const landed = join(root, "landed.json");
  writePod(root, "rfi", [{ sourcePath: "jobs/incoming.ts", on: ["webhook"] }], {
    "jobs/incoming.ts": `import { writeFileSync } from "node:fs";\nwriteFileSync(${JSON.stringify(landed)}, process.argv[2] ?? "");\n`,
  });
  const { jobs } = jobsOver(root);
  const server = createServer((req, res) => void jobs.handleWebhook(req, res));
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  cleanups.push(() => server.close());
  const { port } = server.address() as { port: number };
  const listed = (await jobs.list()).jobs[0]!;
  expect(listed).toMatchObject({
    runsOnItsOwn: false,
    why: expect.stringContaining("newWebhookToken: true"),
    webhook: { url: "http://127.0.0.1:1/pe/hooks/rfi/jobs/incoming", token: "missing" },
  });
  const url = `http://127.0.0.1:${port}/pe/hooks/rfi/jobs/incoming?source=site`;
  const post = (body: string, headers: Record<string, string> = {}) =>
    fetch(url, { method: "POST", body, headers });
  const said = async (response: Response) => [response.status, (await response.json()).error];

  expect(await said(await fetch(url.replace("incoming", "nobody"), { method: "POST" }))).toEqual([
    404,
    expect.stringContaining("pod.jobs"),
  ]);
  expect(await said(await post("{}"))).toEqual([401, expect.stringContaining("newWebhookToken")]);

  const { webhookToken, job } = await jobs.set({
    job: "rfi/jobs/incoming.ts",
    newWebhookToken: true,
  });
  expect(webhookToken?.length).toBeGreaterThanOrEqual(32);
  expect(job).toMatchObject({ runsOnItsOwn: true, why: null, webhook: { token: "set" } });
  expect(await said(await post("{}", { authorization: "Bearer wrong" }))).toEqual([
    401,
    expect.stringContaining("x-pe-signature-256"),
  ]);
  expect(
    await said(await post("x".repeat(17 * 1024), { authorization: `Bearer ${webhookToken}` })),
  ).toEqual([413, expect.stringContaining("16 KiB")]);

  const body = JSON.stringify({ rfi: 42, title: "Duct clash at grid B4" });
  const accepted = await post(body, {
    "x-pe-signature-256": `sha256=${createHmac("sha256", webhookToken!).update(body).digest("hex")}`,
    cookie: "drop=me",
  });
  expect([accepted.status, await accepted.json()]).toEqual([
    202,
    { accepted: true, alreadyRunning: false, job: "rfi/jobs/incoming.ts" },
  ]);
  await until("the job to write what it was sent", () => existsSync(landed));
  const got = JSON.parse(readFileSync(landed, "utf8"));
  expect(got).toMatchObject({
    trigger: "webhook",
    query: { source: "site" },
    body: { rfi: 42, title: "Duct clash at grid B4" },
  });
  expect(got.headers.cookie).toBeUndefined();
  expect(got.headers["x-pe-signature-256"]).toBeUndefined();
  await until(
    "the run to be kept",
    async () => (await jobs.list()).jobs[0]?.last?.status === "succeeded",
  );

  await jobs.set({ job: "rfi/jobs/incoming.ts", on: false });
  expect(await said(await post(body, { authorization: `Bearer ${webhookToken}` }))).toEqual([
    409,
    expect.stringContaining("on: true"),
  ]);
}, 60_000);

test("an update that clears pe.db keeps what a person decided about jobs, and loses only their history", async () => {
  const root = scratch("pe-jobs-update-");
  writePod(
    root,
    "site",
    [
      { sourcePath: "jobs/nightly.ts", at: { time: "17:00" } },
      { sourcePath: "jobs/incoming.ts", on: ["webhook"], scope: "firm" },
    ],
    { "jobs/nightly.ts": 'console.log("ran");\n', "jobs/incoming.ts": 'console.log("heard");\n' },
  );
  const before = jobsOver(root);
  await before.jobs.run("site/jobs/nightly.ts");
  await before.jobs.set({ job: "site/jobs/nightly.ts", on: false });
  await before.jobs.set({ runner: ["firm"] });
  const { webhookToken } = await before.jobs.set({
    job: "site/jobs/incoming.ts",
    newWebhookToken: true,
  });
  expect((await before.jobs.list()).jobs[0]).toMatchObject({
    on: false,
    last: { status: "succeeded" },
  });
  before.stop();

  const { db, jobs } = jobsOver(root, before.machine);
  expect(db.path).not.toBe(before.db.path);
  const after = await jobs.list();
  expect(after.runner).toEqual(["firm"]);
  expect(after.jobs).toMatchObject([
    { on: false, runsOnItsOwn: false, last: null },
    { on: true, runsOnItsOwn: true, why: null, last: null, webhook: { token: "set" } },
  ]);
  await jobs.tickNow(day(new Date(), 1, 17, 5));
  expect((await jobs.list()).jobs[0]?.last).toBeNull();

  const server = createServer((req, res) => void jobs.handleWebhook(req, res));
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  cleanups.push(() => server.close());
  const { port } = server.address() as { port: number };
  const call = (token: string) =>
    fetch(`http://127.0.0.1:${port}/pe/hooks/site/jobs/incoming`, {
      method: "POST",
      headers: { authorization: `Bearer ${token}` },
    });
  expect((await call("wrong")).status).toBe(401);
  expect((await call(webhookToken!)).status).toBe(202);
  await until(
    "the webhook's run to finish",
    async () => (await jobs.list()).jobs[1]?.last?.output === "heard",
  );

  await jobs.set({ job: "site/jobs/nightly.ts", on: true });
  expect((await jobs.list()).jobs[0]).toMatchObject({ on: true, runsOnItsOwn: true });
}, 60_000);

test("a job that wakes Pea with a key reuses the same chat", async () => {
  const dir = scratch("pe-jobs-pea-");
  const db = openPeDb(join(dir, "pe.db"));
  cleanups.push(() => db.close());
  const asked: unknown[] = [];
  const jobs = createPodJobs({
    db,
    machine: stateTree(dir),
    loadPackages: async () => [],
    runThread: async (input) => {
      asked.push(input);
      return { threadId: input.threadId ?? "t-1", reused: input.threadId !== undefined };
    },
  });
  const wake = (prompt: string) => jobs.runPea({ threadKey: "pod:print-check", prompt });
  expect(await wake("Monday")).toEqual({ threadId: "t-1", reused: false });
  expect(await wake("Tuesday")).toEqual({ threadId: "t-1", reused: true });
  expect(asked[1]).toMatchObject({ threadId: "t-1", threadMode: "fresh_session" });
});

test("reopening pe.db after a simulated crash recovers stale running jobs, clears locks, and marks interrupted runs", async () => {
  const root = scratch("pe-jobs-crash-");
  const state = stateTree(scratch("pe-jobs-crash-state-"));
  const dbFile = join(scratch("pe-jobs-crash-db-"), "pe.db");
  const jobId = "crash-pod/jobs/slow.ts";
  writePod(root, "crash-pod", [{ sourcePath: "jobs/slow.ts", everyMinutes: 5 }], {
    "jobs/slow.ts": 'console.log("recovered-ok");\n',
  });

  const crashedDb = openPeDb(dbFile);
  const runId = `pod-job:${jobId}:1000`;
  crashedDb.transaction("simulate-crash", () => {
    crashedDb.raw
      .prepare("INSERT INTO machine (kind, key, value_json, updated_ms) VALUES (?, ?, ?, ?)")
      .run(
        "pod-job",
        jobId,
        JSON.stringify({
          since: 500,
          slot: null,
          last: {
            at: 1000,
            trigger: "interval",
            status: "running",
            ms: 0,
            output: "",
            error: null,
          },
        }),
        1000,
      );
    crashedDb.raw
      .prepare("INSERT INTO machine (kind, key, value_json, updated_ms) VALUES (?, ?, ?, ?)")
      .run(
        "pod-job-lock",
        jobId,
        JSON.stringify({ incarnation: crashedDb.incarnation, runId, startedMs: 1000 }),
        1000,
      );
    crashedDb.raw
      .prepare("INSERT INTO run (id, created_ms, status, receipt_json) VALUES (?, ?, ?, ?)")
      .run(
        runId,
        1000,
        "running",
        JSON.stringify({
          kind: "pod-job",
          job: jobId,
          trigger: "interval",
          incarnation: crashedDb.incarnation,
          status: "running",
        }),
      );
  });

  const peer = createPodJobs({
    db: crashedDb,
    machine: state,
    loadPackages: async () => (await listPackages({ podsRoots: root })).packages,
    runThread: async () => {
      throw Error("unused");
    },
  });
  expect((await peer.run(jobId, {}, 1)).started).toBe(false);
  crashedDb.close();

  const recoveredDb = openPeDb(dbFile);
  cleanups.push(() => recoveredDb.close());
  expect(
    recoveredDb.raw
      .prepare("SELECT key FROM machine WHERE kind = 'pod-job-lock' AND key = ?")
      .get(jobId),
  ).toBeUndefined();
  const recoveredJobRow = recoveredDb.raw
    .prepare("SELECT value_json FROM machine WHERE kind = 'pod-job' AND key = ?")
    .get(jobId) as { value_json: string };
  expect(JSON.parse(recoveredJobRow.value_json).last).toMatchObject({
    status: "failed",
    error: "Pe stopped before this run finished.",
  });
  expect(recoveredDb.raw.prepare("SELECT status FROM run WHERE id = ?").get(runId)).toEqual({
    status: "interrupted",
  });

  const recoveredJobs = createPodJobs({
    db: recoveredDb,
    machine: state,
    loadPackages: async () => (await listPackages({ podsRoots: root })).packages,
    runThread: async () => {
      throw Error("unused");
    },
  });
  expect((await recoveredJobs.list()).jobs[0]?.last).toMatchObject({
    status: "failed",
    error: "Pe stopped before this run finished.",
  });
  const rerun = await recoveredJobs.run(jobId);
  expect(rerun).toMatchObject({
    started: true,
    job: { last: { status: "succeeded", output: "recovered-ok", error: null } },
  });
}, 60_000);
