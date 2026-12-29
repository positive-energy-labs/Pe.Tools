import {
  copyFileSync,
  existsSync,
  readdirSync,
  readFileSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { revitPids } from "./clients.ts";
import {
  ADDIN_GENERATION,
  copyHashed,
  git,
  loadRun,
  pidAlive,
  runDir,
  saveRun,
  sha256File,
} from "./env.ts";
import {
  appendJobResult,
  computeDeadlineDelayMs,
  Deferred,
  Failed,
  holdSessionLock,
  readSessionHolder,
  secondsSinceInput,
} from "./fleet.ts";
import { detachArgs, pickModels, refuseModelYear } from "./prepare.ts";
import { setupRun } from "./setup.ts";
import type { Drive } from "./drive.ts";

export function stampNow(): string {
  const d = new Date();
  const p = (n: number) => String(n).padStart(2, "0");
  return `${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;
}

export function listLeftOpen(checkout: string): string[] {
  const acceptDir = join(checkout, ".artifacts", "accept");
  if (!existsSync(acceptDir)) return [];
  const found: Array<{ name: string; mtime: number }> = [];
  for (const e of readdirSync(acceptDir, { withFileTypes: true })) {
    if (!e.isDirectory()) continue;
    const runPath = join(acceptDir, e.name);
    const openFile = join(runPath, "ev", "open.json");
    if (
      !existsSync(openFile) ||
      !existsSync(join(runPath, "run.json")) ||
      existsSync(join(runPath, "ev", "teardown.json"))
    )
      continue;
    try {
      const row = JSON.parse(readFileSync(openFile, "utf8")) as {
        driver?: number;
        session?: string | null;
      };
      if (row.driver === process.pid || (!row.session && row.driver && pidAlive(row.driver)))
        continue;
      found.push({ name: e.name, mtime: statSync(openFile).mtimeMs });
    } catch {
      continue;
    }
  }
  return found.sort((a, b) => a.mtime - b.mtime).map((x) => x.name);
}

const settingsOf = (args: readonly string[]) =>
  args.filter((a, i) => a !== "--model" && args[i - 1] !== "--model");

function hostCode(base: string, checkout: string) {
  const buildSpecs = ["dotnet", ".config", ":(glob)*", ":!*.cs", ":!*.md", ":!dotnet/*Tests/*"];
  const untracked = git(
    ["ls-files", "--others", "--exclude-standard", "--", ...buildSpecs],
    checkout,
  )
    .split(/\r?\n/)
    .filter(Boolean);
  return {
    base,
    build: [
      git(["diff", base, "--", ...buildSpecs], checkout),
      ...untracked.map((n) => `${n} ${sha256File(join(checkout, n))}`),
    ],
    contracts: git(
      ["diff", base, "--", "dotnet/Pe.Shared.HostContracts", "ts/pnpm-lock.yaml"],
      checkout,
    ),
    ts: git(
      [
        "diff",
        base,
        "--",
        "ts",
        ":!ts/pnpm-lock.yaml",
        ":!ts/tests",
        ":!ts/products/**/journeys/**",
      ],
      checkout,
    ),
  };
}

function hostStartedFrom(d: Drive) {
  const file = join(d.evidence, "host-code.json");
  return existsSync(file)
    ? (JSON.parse(readFileSync(file, "utf8")) as ReturnType<typeof hostCode>)
    : { base: loadRun(d.run, d.checkout).commit, contracts: "", build: [""], ts: "" };
}

export function enterDrive(d: Drive): void {
  if (d.session) {
    const held = holdSessionLock(d.session, d.given, d.checkout);
    if (!held)
      throw new Failed(
        `session ${d.session} is in use by ${readSessionHolder(d.session, d.checkout)}.`,
      );
    d.lock = held;
  }
  const mine = d.leftOpen().filter((run) => {
    const row = JSON.parse(
      readFileSync(join(runDir(run, d.checkout), "ev", "open.json"), "utf8"),
    ) as { drive?: string; session?: string | null; owner?: string | null };
    return (
      row.drive === d.name && (row.session ?? null) === d.session && (row.owner ?? null) === d.owner
    );
  });
  d.reused = mine.length > 0;
  d.tag = d.reused ? `${stampNow().slice(5)}-` : "";
  d.use(mine.at(-1) ?? `${d.name}-${stampNow()}`);
  if (d.reused) d.record((d.opened().args as string[]) ?? [], Boolean(d.opened().ready));
  d.commit = git(["rev-parse", "HEAD"], d.checkout);
  const porcelain = git(["status", "--porcelain"], d.checkout);
  d.edited = porcelain ? porcelain.split(/\r?\n/) : [];
  process.stdout.write(
    `DRIVE ${d.run} at ${d.commit.slice(0, 9)}${d.edited.length > 0 ? " with local edits" : ""}\n`,
  );
  if (process.env.JOB_ENDS && Number.isFinite(Number(process.env.JOB_ENDS))) {
    const ends = Number(process.env.JOB_ENDS);
    d.deadlineTimer = setTimeout(() => {
      d.timedOut = true;
      const at =
        d.steps.length > 0 ? `step ${d.steps.length} (${d.steps.at(-1)!.name})` : "the first step";
      const why = `fleet ends this job in ${(Math.max(0, ends - Date.now() / 1000) / 60).toFixed(0)} min; ended at ${at}`;
      process.stdout.write(`OUT OF TIME: ${why}\n`);
      void d.finish(new Failed(why)).finally(() => process.exit(1));
    }, computeDeadlineDelayMs(ends));
    d.deadlineTimer.unref();
  }
}

export async function endIdleRuns(d: Drive): Promise<void> {
  for (const run of d.leftOpen()) {
    const row = JSON.parse(
      readFileSync(join(runDir(run, d.checkout), "ev", "open.json"), "utf8"),
    ) as { session?: string | null; owner?: string | null };
    const needLock = Boolean(row.session && row.session !== d.session);
    const held = needLock ? holdSessionLock(row.session!, d.given, d.checkout) : null;
    if (needLock && !held) continue;
    try {
      if ((row.owner ?? null) === d.owner) {
        await d.teardown(run);
        continue;
      }
      const live = new Set(await revitPids());
      if ((loadRun(run, d.checkout).revitPids ?? []).some((p) => live.has(p))) {
        await d.step("no Revit of another owner is open here", () => {
          throw new Failed(
            `${run} still has Revit open (owner: ${row.owner || "hand"}); run teardown ${run}`,
          );
        });
      }
    } finally {
      held?.release();
    }
  }
}

async function tryReuse(d: Drive, args: readonly string[]): Promise<string | null> {
  const before = d.opened();
  if (!before.ready) return "last setup did not finish";
  if (
    JSON.stringify(settingsOf((before.args as string[]) ?? [])) !== JSON.stringify(settingsOf(args))
  )
    return "setup arguments changed";
  let state = loadRun(d.run, d.checkout);
  if (!pidAlive(state.host?.pid)) return "Host ended";
  if (!state.hostOnly && !(state.revitPids ?? []).some((p) => pidAlive(p))) return "Revit ended";
  const asks = await d.dialog();
  if (asks) return `Revit waiting on dialog ${JSON.stringify(asks.title)}`;
  const started = hostStartedFrom(d);
  const now = hostCode(started.base, d.checkout);
  if (now.contracts !== started.contracts) return "Host contracts changed";
  if (!state.hostOnly && state.web && now.ts !== started.ts)
    return "TypeScript changed and web rebuild needs Revit closed";
  if (!state.hostOnly && JSON.stringify(now.build) !== JSON.stringify(started.build))
    return "non-C# Revit build input changed";
  if (now.ts !== started.ts) {
    await d.restartHost();
    d.keep("host-code", now, false);
  }
  if (state.hostOnly) return null;
  let session = d.activeSessionId();
  const listed = await d.sdkCli("list models", ["docs", "list", "--launch", session]);
  const docsList = Array.isArray(listed)
    ? listed
    : ((listed as { documents?: unknown[] })?.documents ?? []);
  for (const [i, raw] of docsList.entries()) {
    const doc = raw as { key?: { id?: string }; fence?: unknown };
    await d.sdkCli(`close model ${i + 1}`, [
      "docs",
      "close",
      "--launch",
      session,
      "--doc-id",
      String(doc.key?.id ?? ""),
      ...(doc.fence ? ["--fence-json", JSON.stringify(doc.fence)] : []),
    ]);
  }
  const edits = git(
    ["diff", "-U0", state.commit, "--", "dotnet/*.cs", ":!dotnet/*Tests/*"],
    d.checkout,
  );
  const loadedFile = join(d.root, "loaded.diff");
  const edited = edits !== (existsSync(loadedFile) ? readFileSync(loadedFile, "utf8") : "");
  const snapshot = Boolean(state.snapshot);
  if (!snapshot || edited) {
    await d.step(snapshot ? "restart Revit for C# edits" : "hot reload", async () => {
      const adopt = (lid?: string | null) => {
        if (!lid) return;
        session = lid;
        const cur = loadRun(d.run, d.checkout);
        if (!cur.sessions.includes(lid)) cur.sessions.push(lid);
        cur.activeSession = lid;
        saveRun(d.run, cur, d.checkout);
      };
      const req = { launchId: session, projectPath: resolve(d.checkout, ADDIN_GENERATION) };
      const res = await d.sdk().hotReloadSession({ ...req, restart: snapshot });
      if (res.restartedSession?.session.launchId) adopt(res.restartedSession.session.launchId);
      else if (res.restartRequired || (edited && !snapshot && !res.applied))
        adopt(
          (await d.sdk().hotReloadSession({ ...req, restart: true })).restartedSession?.session
            .launchId,
        );
      writeFileSync(loadedFile, edits, "utf8");
    });
  }
  if (JSON.stringify(d.opened().args) !== JSON.stringify(args)) {
    state = await d.step("copy the models of this drive", () => {
      const cur = loadRun(d.run, d.checkout);
      const chosen = pickModels(args, cur.devYear ?? "2026");
      refuseModelYear(chosen, cur.devYear ?? "2026");
      for (const old of cur.modelCopies) old.replaced = true;
      cur.docs = [];
      for (const [src, alias] of chosen) {
        const source = resolve(src);
        const target = join(d.root, "docs", alias || basename(source));
        const digest = copyHashed(source, target);
        cur.modelCopies.push({ source, copy: target, sourceSha256: digest, copySha256: digest });
        cur.docs.push(target);
      }
      saveRun(d.run, cur, d.checkout);
      d.record(args, true);
      return cur;
    });
  }
  for (const [i, m] of state.modelCopies.filter((c) => !c.replaced).entries()) {
    copyFileSync(m.source, m.copy);
    await d.openModel(`open model ${i + 1}`, m.copy, detachArgs(m.copy));
  }
  return null;
}

export async function setupDrive(d: Drive, rawArgs: readonly string[]): Promise<void> {
  if (
    d.watchMinutes === null &&
    (process.env.JOB_REVIT_SEAT ?? "none") !== "none" &&
    !("JOB_ENDS" in process.env)
  ) {
    await d.step("this job says when it ends", () => {
      throw new Failed("fleet did not set JOB_ENDS; refusing to start Revit");
    });
  }
  if (d.watchMinutes !== null && d.watchSince === null) {
    await d.step(`nobody used this computer for ${d.watchMinutes} min`, () => {
      const quiet = secondsSinceInput();
      if (quiet < d.watchMinutes! * 60) {
        const why = `last input was ${(quiet / 60).toFixed(1)} min ago`;
        if (process.env.JOB_REVIT_SEAT) throw new Deferred(why);
        throw new Failed(why);
      }
      d.watchSince = Date.now();
    });
  }
  const args =
    d.reuseSession && !rawArgs.includes("--reuse") && !rawArgs.includes("--host-only")
      ? [...rawArgs, "--reuse"]
      : [...rawArgs];
  if (d.reused) {
    const why = await tryReuse(d, args);
    if (!why) return;
    process.stdout.write(`  setting up again, because ${why}\n`);
    await d.teardown();
    d.reused = false;
    d.tag = "";
    d.use(`${d.name}-${stampNow()}`);
  }
  await endIdleRuns(d);
  d.record(args, false);
  d.keep("host-code", hostCode(d.commit, d.checkout), false);
  const running = d.step("setup", () => setupRun(d.run, args, { checkout: d.checkout }));
  d.pendingSetup = running;
  try {
    await running;
  } finally {
    d.pendingSetup = null;
  }
  d.record(args, true);
}

function copyJournals(home: string, evidence: string): void {
  const stack = [home];
  while (stack.length > 0) {
    for (const e of readdirSync(stack.pop()!, { withFileTypes: true })) {
      const full = join(e.parentPath, e.name);
      if (e.isDirectory()) stack.push(full);
      else if (e.name.startsWith("journal") && e.name.endsWith(".txt")) {
        try {
          copyFileSync(full, join(evidence, `${basename(dirname(dirname(full)))}-${e.name}`));
        } catch {
          continue;
        }
      }
    }
  }
}

export async function finishDrive(
  d: Drive,
  error: unknown,
): Promise<{ verdict: "PASS" | "FAIL" | "DEFER"; exitCode: number }> {
  const queuedSeat =
    (process.env.JOB_REVIT_SEAT ?? "none") !== "none" && process.env.JOB_REVIT_SEAT !== "";
  if (error instanceof Deferred) {
    d.watchSince = null;
    for (const target of [d.run, ...d.peers]) {
      if (existsSync(join(runDir(target, d.checkout), "run.json"))) {
        await d.teardown(target).catch(() => undefined);
      }
    }
    d.keep(
      d.verdictName,
      {
        verdict: "DEFER",
        failure: null,
        reason: error.message,
        run: d.run,
        commit: d.commit,
        reused: d.reused,
        edited: d.edited,
        knownFaults: [],
        steps: d.steps,
      },
      false,
    );
    process.stdout.write(`DEFER ${d.run}: ${error.message} (exit 75, retry later)\n`);
    return { verdict: "DEFER", exitCode: 75 };
  }
  let failure =
    error == null && d.steps.length === 0
      ? "no step ran"
      : error != null
        ? error instanceof Failed
          ? error.message
          : String(error)
        : null;
  const shared =
    Boolean(failure) && (d.watchMinutes !== null || d.timedOut || d.alone || queuedSeat);
  const wanted =
    Boolean(d.opened().ready) && (Boolean(failure) || d.keepOpen || Boolean(d.session));
  const left = wanted && !shared && !d.alone && !queuedSeat;
  d.watchSince = null;
  if (shared && existsSync(join(d.root, "run.json"))) {
    const home = loadRun(d.run, d.checkout).home;
    if (home && existsSync(home)) copyJournals(home, d.evidence);
  }
  if (left)
    process.stdout.write(
      `LEFT OPEN ${d.run}: teardown with node ts/tools/drive/src/cli.ts teardown ${d.run}\n`,
    );
  let teardownRan = false;
  let teardownFailed = false;
  for (const target of [...(left ? [] : [d.run]), ...d.peers]) {
    if (!existsSync(join(runDir(target, d.checkout), "run.json"))) continue;
    teardownRan = true;
    try {
      await d.teardown(target);
    } catch (stuck) {
      teardownFailed = true;
      const msg = stuck instanceof Error ? stuck.message : String(stuck);
      failure = failure ? `${failure}; then teardown: ${msg}` : `teardown: ${msg}`;
    }
  }
  const teardownState = teardownFailed ? "failed" : left ? "left" : teardownRan ? "clean" : "none";
  const verdict: "PASS" | "FAIL" = failure ? "FAIL" : "PASS";
  const known = d.steps
    .filter((s) => s.known)
    .map((s) => ({ fault: s.known!, step: s.step, name: s.name }));
  const seconds = d.steps.reduce((acc, s) => acc + s.seconds, 0);
  d.keep(
    d.verdictName,
    {
      verdict,
      failure,
      run: d.run,
      commit: d.commit,
      reused: d.reused,
      edited: d.edited,
      knownFaults: known,
      teardown: teardownState,
      steps: d.steps,
    },
    false,
  );
  if (process.env.JOB_RESULT_FILE) {
    appendJobResult(process.env.JOB_RESULT_FILE, {
      check: d.given,
      run: d.run,
      commit: d.commit,
      edited: d.edited.length > 0,
      verdict,
      failure,
      knownFaults: known,
      reusedRevit: d.reused,
      seconds: Math.round(seconds),
      checkout: d.checkout,
      runDir: d.root,
      teardown: teardownState,
      steps: d.steps.map((s) => ({ name: s.name, ok: s.ok, seconds: s.seconds })),
    });
  }
  const short =
    failure && failure.length > 600
      ? `${failure.slice(0, 600)} (cut, ${failure.length} chars)`
      : failure;
  process.stdout.write(
    `${verdict} ${d.run}: ${d.steps.length} steps, ${seconds.toFixed(0)} s, ${d.evidence}${short ? `\n  ${short}` : ""}\n`,
  );
  return { verdict, exitCode: failure ? 1 : 0 };
}
