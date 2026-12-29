import { spawn } from "node:child_process";
import { closeSync, openSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { RevitAgentClient } from "@pe/revit-client/client";
import { addinNotBuiltHere } from "./build.ts";
import {
  ADDIN,
  appendRunLog,
  buildRunEnv,
  CHECKOUT,
  DEV_REVIT_YEAR,
  PRODUCT_ID,
  PRODUCT_SLUG,
  runDir,
  samePath,
  saveRun,
  sdkStateRoot,
  valueList,
  type RunState,
} from "./env.ts";
import { Failed } from "./fleet.ts";
import { discoverRunService, rawHttp, refuseOwner } from "./host.ts";
import { detachArgs, installedAddinManifest, isWorksharedModel } from "./models.ts";
import {
  createSdkClient,
  recordRevit,
  sdkCall,
  sessionActive,
  sessionLaunchId,
} from "./sdk-cli.ts";
import { census } from "./teardown.ts";

export async function devSession(
  run: string,
  state: RunState,
  args: readonly string[],
  opts?: { onPlanned?: () => Promise<void> | void },
): Promise<void> {
  const checkout = state.checkout || CHECKOUT;
  const session = `acc-${run}`;
  const foreground = args.includes("--foreground");
  const allAddins = args.includes("--all-addins");
  const expectedShape = allAddins ? "userWithAddins" : "isolated";
  const reuse =
    args.includes("--reuse") || Boolean(state.reuse) || process.env.PE_KEEP_WARM === "1";
  const configs = valueList(args, "--configuration");
  const configuration = configs[0]?.trim() || state.configuration || undefined;
  const snapshot = args.includes("--hot-reload")
    ? false
    : args.includes("--snapshot")
      ? true
      : (state.snapshot ?? true);
  const year = Number(state.devYear || DEV_REVIT_YEAR);
  const client = createSdkClient(state);
  try {
    const startReq = {
      revitMajorYear: year,
      lane: "dev",
      launchId: session,
      projectPaths: [resolve(checkout, ADDIN)],
      configuration: configuration ?? null,
      snapshot,
      allAddins,
      reuseExisting: reuse,
      background: !foreground,
      stateRoot: sdkStateRoot(state),
    };
    const plan = await client.planSession(startReq);
    writeFileSync(
      join(runDir(run, checkout), "ev", "session-start-plan.json"),
      JSON.stringify(plan, null, 2),
      "utf8",
    );
    if (plan.shape !== expectedShape) {
      throw new Failed(`The start plan must confirm launch shape '${expectedShape}' before launch`);
    }
    if (Boolean(plan.snapshot) !== snapshot) {
      throw new Failed(`The start plan must confirm snapshot=${String(snapshot)} before launch`);
    }
    if (opts?.onPlanned) await opts.onPlanned();
    state.sessions.push(session);
    saveRun(run, state, checkout);
    const started = await client.startSession(startReq);
    writeFileSync(
      join(runDir(run, checkout), "ev", "session-start.json"),
      JSON.stringify(started, null, 2),
      "utf8",
    );
    recordRevit(run, state, started);
    if (started.session.state.toLowerCase() !== "ready") {
      throw new Failed(
        "Start did not establish a Ready session; inspect receipts and use teardown",
      );
    }
    if (started.session.shape !== expectedShape) {
      throw new Failed(`The session did not start with shape '${expectedShape}'; use teardown`);
    }
    if (state.addinBuilds && state.addinBuilds.length > 0) {
      const stale = addinNotBuiltHere(state.addinBuilds, [started.session]);
      if (stale) {
        throw new Failed(`${stale}. Nothing was tested; use teardown`);
      }
    }
    const pipeClient = RevitAgentClient.fromLaunch(session, PRODUCT_ID, {
      cliBinary: "dotnet",
      cliPrefixArgs: ["tool", "run", "pe-revit", "--"],
      stateRoot: sdkStateRoot(state) ?? undefined,
      expectedProductId: PRODUCT_ID,
      env: buildRunEnv(state),
    });
    try {
      for (let i = 0; i < state.docs.length; i += 1) {
        const docPath = state.docs[i]!;
        const label = `doc-open-${i}`;
        try {
          const opened = await pipeClient.openDocument({
            path: docPath,
            linksPolicy: "allow",
            detachFromCentral: isWorksharedModel(docPath),
            windowMode: foreground ? null : "headless",
          });
          writeFileSync(
            join(runDir(run, checkout), "ev", `${label}.json`),
            JSON.stringify(opened, null, 2),
            "utf8",
          );
        } catch (err) {
          const pid = started.session.process?.pid ?? started.statuses[0]?.process.pid ?? null;
          let diag = String(err);
          if (pid) {
            try {
              const seen = await client.seatDialogs(pid);
              writeFileSync(
                join(runDir(run, checkout), "ev", `${label}-dialogs.json`),
                JSON.stringify(seen, null, 2),
                "utf8",
              );
              const desc = seen.dialogs
                .map(
                  (w) =>
                    `${JSON.stringify(w.title)} with buttons ${JSON.stringify(w.buttons.map((b) => b.text))} saying ${JSON.stringify(w.bodyText.slice(0, 400))}`,
                )
                .join("; ");
              diag = `${diag}; Revit ${pid} shows ${desc || "no window"}`;
            } catch {
              diag = `${diag}; failed to inspect dialogs on pid ${pid}`;
            }
          }
          throw new Failed(`Model open failed: ${diag}. Receipts are under ${label}; use teardown`);
        }
      }
    } finally {
      await pipeClient.close();
    }
  } finally {
    await client.close();
  }
  census(run, "setup", checkout);
}

export async function installedSession(
  run: string,
  state: RunState,
  args: readonly string[],
): Promise<void> {
  const checkout = state.checkout || CHECKOUT;
  const installation = state.installation!;
  appendRunLog(
    run,
    `installed ${installation.version}: actual home ${state.home}; writes will be recorded`,
    checkout,
  );
  const prior = state.serviceBefore as { pid?: number; port?: number } | null | undefined;
  refuseOwner(state, prior?.pid, prior?.port);
  const [beforeCode, before] = sdkCall(run, "sessions-before", ["session", "list"], checkout);
  if (beforeCode !== 0 || !Array.isArray(before)) {
    throw new Failed("Installed SDK census failed; no session was started");
  }
  const session = `acc-${run}`;
  if (
    before.some(
      (row) =>
        row &&
        typeof row === "object" &&
        sessionLaunchId(row as Record<string, unknown>).toLowerCase() === session.toLowerCase() &&
        sessionActive(row as Record<string, unknown>),
    )
  ) {
    throw new Failed(`Session ${session} already exists; choose a new run name`);
  }
  const foreground = args.includes("--foreground");
  const reuse = args.includes("--reuse") || process.env.PE_KEEP_WARM === "1";
  const addinPath = installedAddinManifest("2025", installation.root);
  const startArgs = [
    "session",
    "start",
    "--lane",
    "installed",
    "--launch-id",
    session,
    "--year",
    "2025",
    "--product",
    `${PRODUCT_ID}=${PRODUCT_SLUG}:${addinPath}`,
    ...(reuse ? ["--reuse"] : []),
    ...(foreground ? [] : ["--background"]),
  ];
  const [planCode, plan] = sdkCall(run, "session-start-plan", [...startArgs, "--plan"], checkout);
  if (
    planCode !== 0 ||
    !plan ||
    typeof plan !== "object" ||
    (plan as Record<string, unknown>).lane !== "installed"
  ) {
    throw new Failed(
      "Installed session plan did not establish installed payload; no session was started",
    );
  }
  const logPath = join(runDir(run, checkout), "host.log");
  const fd = openSync(logPath, "a");
  const hostProc = spawn(installation.host, [], {
    cwd: installation.root,
    env: buildRunEnv(state),
    stdio: ["ignore", fd, fd],
    windowsHide: true,
  });
  closeSync(fd);
  let svc = null;
  try {
    const deadline = Date.now() + 60_000;
    while (hostProc.exitCode === null && Date.now() < deadline) {
      const candidate = discoverRunService(state);
      if (candidate && candidate.pid === hostProc.pid && candidate.instanceId) {
        svc = candidate;
        break;
      }
      await new Promise((r) => setTimeout(r, 1000));
    }
    if (!svc) {
      throw new Failed(
        `Installed host ${hostProc.pid} did not claim its service (exit=${hostProc.exitCode}); inspect host.log`,
      );
    }
    refuseOwner(state, svc.pid, svc.port);
    state.host = {
      pid: hostProc.pid,
      port: svc.port,
      service: svc.file,
      instanceId: svc.instanceId,
      owned: true,
    };
    state.web = `http://127.0.0.1:${svc.port}`;
    saveRun(run, state, checkout);
  } catch (err) {
    hostProc.kill();
    throw err;
  }
  const status = await rawHttp(state, "service", "GET", "/host/status", undefined, {
    svc,
    timeoutSec: 10,
  });
  writeFileSync(
    join(runDir(run, checkout), "ev", "host-status.json"),
    JSON.stringify(status, null, 2),
    "utf8",
  );
  const body = (status.body ?? {}) as Record<string, unknown>;
  if (
    status.status !== 200 ||
    body.lane !== "installed" ||
    body.sourceRoot ||
    body.serviceName !== "host" ||
    body.processId !== svc.pid ||
    !samePath(String(body.installedRoot ?? ""), installation.root) ||
    !samePath(String(body.executablePath ?? ""), installation.host)
  ) {
    throw new Failed("Installed host status identity mismatch; no model opened");
  }
  state.sessions.push(session);
  saveRun(run, state, checkout);
  const [startCode, started] = sdkCall(run, "session-start", startArgs, checkout);
  if (startCode !== 0 || !started || typeof started !== "object") {
    throw new Failed(
      "Installed start failed; inspect session-start receipt and run census/teardown",
    );
  }
  for (let i = 0; i < state.docs.length; i += 1) {
    const doc = state.docs[i]!;
    const [openCode] = sdkCall(
      run,
      `doc-open-${i}`,
      [
        "docs",
        "open",
        "--launch",
        session,
        "--path",
        doc,
        "--links",
        "allow",
        ...detachArgs(doc),
        ...(foreground ? [] : ["--window", "headless"]),
      ],
      checkout,
    );
    if (openCode !== 0) {
      throw new Failed(`Opening model copy ${i} failed; inspect its receipt before continuing`);
    }
  }
  census(run, "setup", checkout);
}
