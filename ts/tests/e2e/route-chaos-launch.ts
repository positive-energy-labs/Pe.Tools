import { scenarios } from "../journey-fixtures/route-scenarios.ts";
import { wait as waitFor, exited, stopOwned } from "./owned-runtime.ts";
// One owned demo runtime, or an explicit borrowed browser/server. Never starts Revit.
import { spawn, execFile, type ChildProcess } from "node:child_process";
import { promisify, parseArgs } from "node:util";
import { openBrowser, type BrowserSession, type SessionInfo } from "@pe/browser";
import { cp, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { resolve, join } from "node:path";
import { createHash } from "node:crypto";
import { productPathNames } from "../../packages/host-contracts/src/contracts/product.ts";

const exec = promisify(execFile);
const { values } = parseArgs({
  args: process.argv.slice(process.argv[2] === "--" ? 3 : 2),
  options: {
    attached: { type: "boolean" },
    source: { type: "string" },
    url: { type: "string" },
    port: { type: "string" },
    target: { type: "string" },
    suite: { type: "string", default: "chaos" },
    seed: { type: "string", default: "20261023" },
    test: { type: "string" },
    "startup-timeout": { type: "string", default: "90000" },
    "app-window": { type: "boolean" },
    require: { type: "string", default: "refresh,reconnect,worker" },
    revit: { type: "boolean" },
  },
});
const scenario = scenarios[values.suite!];
const startupTimeout = Number(values["startup-timeout"]);
if (!Number.isSafeInteger(startupTimeout) || startupTimeout <= 0)
  throw Error("--startup-timeout must be a positive number of milliseconds");
if (!scenario) throw Error("--suite must be " + Object.keys(scenarios).join(", "));
if (values.revit && (!scenario.revit || !process.env.PE_TOOLS_PRODUCT_HOME))
  throw Error(
    "--revit requires a scenario that supports it and the caller's PE_TOOLS_PRODUCT_HOME",
  );
if (!scenario.attach && (values.attached || values.url || values.port || values.target))
  throw Error("The required product suites own their isolated runtime and browser");
const testTs = resolve(import.meta.dirname, "../..");
const source = resolve(values.source ?? join(testTs, ".."));
const leaseThread = "caa00000-0000-4000-8000-000000000001";
const conversation = values.suite === "conversation-work";
const dir = resolve(
  process.env.CONVERSATION_WORK_ARTIFACT_DIR && conversation
    ? process.env.CONVERSATION_WORK_ARTIFACT_DIR
    : join(
        testTs,
        "..",
        ".artifacts",
        "runs",
        `browser-${new Date().toISOString().slice(0, 10).replaceAll("-", "")}-route-launch`,
        `${values.seed}-${Date.now()}`,
      ),
);
await mkdir(dir, { recursive: true });
const receipt = {
  suite: values.suite,
  test: values.test ?? null,
  mode: values.attached ? "attached" : "owned-source-no-revit-no-tray",
  inference: conversation ? "substituted-t3-provider" : "none",
  hostSource: {
    commit: "",
    productDirty: "",
    entry: "ts/apps/host/src/dev.ts",
    loader: "jiti/register",
  },
  service: "",
  source,
  seed: values.seed,
  started: new Date().toISOString(),
  hostPid: 0,
  home: "",
  hostPort: 0,
  web: "",
  browser: "",
  browserInfo: undefined as SessionInfo | undefined,
  browserPort: 0,
  target: "",
  documentReady: undefined as
    | { url: string; status: number; elapsedMs: number; bytes: number }
    | undefined,
  tray: undefined as
    | { before: string | null; after: string | null; changed: boolean; sampleMs: number }
    | undefined,
  result: "running",
  cleanup: [] as string[],
};
const save = () => writeFile(join(dir, "custody.json"), JSON.stringify(receipt, null, 2));
const journeyResultPath = join(dir, "journey-result.json");
const env: NodeJS.ProcessEnv = { ...process.env, PE_BROWSER_HOME: join(dir, "browser-home") };
let host: ChildProcess | undefined;
let testProcess: ChildProcess | undefined;
let hostLog = "";
let cancelled = false;
let documentAbort: AbortController | undefined;
let token = "";
let browser: BrowserSession | undefined;
let trayMonitor: ReturnType<typeof setInterval> | undefined;
const trayHash = async () => {
  const bytes = await readFile(join(source, ".artifacts", "dev-tray", "session.json")).catch(
    (error) => {
      if (error.code === "ENOENT") return undefined;
      throw error;
    },
  );
  return bytes ? createHash("sha256").update(bytes).digest("hex") : null;
};
const wait = <T>(read: () => Promise<T | undefined>, label: string, timeout: number) =>
  waitFor(read, label, timeout, () => cancelled);
const interrupt = () => {
  cancelled = true;
  documentAbort?.abort(new Error("Interrupted during source document readiness"));
  if (testProcess)
    void stopOwned(testProcess).catch((error) => receipt.cleanup.push(String(error)));
};
process.once("SIGINT", interrupt);
process.once("SIGTERM", interrupt);
try {
  receipt.hostSource.commit = (
    await exec("git", ["rev-parse", "HEAD"], { cwd: source, windowsHide: true })
  ).stdout.trim();
  receipt.hostSource.productDirty = (
    await exec(
      "git",
      ["status", "--porcelain", "--untracked-files=all", "--", "ts/apps", "ts/packages"],
      { cwd: source, windowsHide: true },
    )
  ).stdout.trim();
  if (receipt.hostSource.productDirty)
    throw Error("UNPROVEN_STARTUP: product source must be committed before starting the host");
  let web = values.url;
  let port = Number(values.port);
  let target = values.target;
  if (values.attached) {
    if (!web || !port || !target || !values.source)
      throw new Error(
        "Attached mode requires --url, --port, --target and --source for served-build provenance; it borrows them without lifecycle changes",
      );
  } else {
    if (values.suite === "chaos") {
      receipt.tray = { before: await trayHash(), after: null, changed: false, sampleMs: 1000 };
      trayMonitor = setInterval(() => {
        void trayHash()
          .then((hash) => {
            if (hash !== receipt.tray!.before) receipt.tray!.changed = true;
          })
          .catch((error) => {
            receipt.tray!.changed = true;
            receipt.cleanup.push(`Tray observation: ${String(error)}`);
          });
      }, 1000);
    }
    // --revit shares the caller's drive home with Pe.App; every other suite isolates its own.
    // ADR 0037: harness state must not inherit this checkout's instructions.
    const home = values.revit
      ? env.PE_TOOLS_PRODUCT_HOME!
      : await mkdtemp(join(tmpdir(), "pe-route-home-"));
    receipt.home = home;
    env.PE_TOOLS_PRODUCT_HOME = home;
    env.LOCALAPPDATA = values.revit ? home : join(dir, "localappdata");
    env.APPDATA = join(dir, "appdata");
    env.PE_LANE = "dev";
    // Discard inherited bindings. The source entrypoint creates its canonical isolated receipt.
    for (const key of [
      "PE_TOOLS_HOST_SERVICE_NAME",
      "PE_TOOLS_HOST_BASE_URL",
      "PE_TOOLS_FRONTEND_BASE_URL",
      "PE_SERVICE_LEASE_PATH",
      "PE_TEST_HOME_ROOT",
    ])
      delete env[key];
    await mkdir(home, { recursive: true });
    // Chrome writes installed-app icons deep inside its owned profile. Keep that path short on Windows.
    if (values["app-window"]) env.PE_BROWSER_HOME = join(home, "browser");
    await mkdir(env.LOCALAPPDATA!, { recursive: true });
    await mkdir(env.APPDATA!, { recursive: true });
    if (values.suite === "place-navigation") {
      env[productPathNames.sharedRootVariable] = join(home, "fixture-firm");
      const { seedPlaces } = await import("../journey-fixtures/places.fixture.ts");
      await seedPlaces(home);
    }
    if (conversation) {
      // A substituted inference run must never load the real firm's credentials or gateway.
      env[productPathNames.sharedRootVariable] = join(home, "fixture-firm");
      env.CONVERSATION_WORK_ARTIFACT_DIR = dir;
      const { seedConversationWork } =
        await import("../journey-fixtures/conversation-work.fixture.ts");
      const seed = await seedConversationWork(home, dir);
      Object.assign(env, seed.providerEnv);
    }
    if (values.suite === "chaos") {
      // The lease witness selects a saved session. Tool entry itself creates none.
      const { seedT3Sessions } = await import("../journey-fixtures/t3-sessions.ts");
      const seed = await seedT3Sessions(home, [
        { id: leaseThread, title: "Route continuity proof" },
      ]);
      Object.assign(env, seed.providerEnv);
    }
    host = spawn(
      process.execPath,
      [
        "--import",
        "jiti/register",
        "src/dev.ts",
        ...(values.revit ? [] : ["--no-revit"]),
        "--no-tray",
      ],
      {
        cwd: join(source, "ts", "apps", "host"),
        env,
        stdio: ["ignore", "pipe", "pipe", "ipc"],
        windowsHide: true,
      },
    );
    host.once("error", (error) => {
      hostLog += `\n${String(error)}`;
    });
    const log = (chunk: Buffer) => {
      hostLog += chunk.toString();
      void writeFile(join(dir, "host.log"), hostLog);
    };
    host.stdout?.on("data", log);
    host.stderr?.on("data", log);
    receipt.hostPid = host.pid ?? 0;
    await save();
    const serviceDir = join(home, ".local-state", "state", "service");
    const service = await wait(
      async () => {
        if (host!.exitCode !== null) throw new Error(`Source host exited: ${hostLog.slice(-3000)}`);
        const files = await readdir(serviceDir).catch(() => []);
        for (const file of files.filter((file) =>
          file.endsWith(values.revit ? ".json" : "-no-revit.json"),
        )) {
          const row = JSON.parse(await readFile(join(serviceDir, file), "utf8"));
          if (
            row.pid === host!.pid &&
            resolve(row.sourceRoot).toLowerCase() === source.toLowerCase()
          ) {
            receipt.service = join(serviceDir, file);
            return row;
          }
        }
      },
      "isolated no-Revit host service receipt",
      startupTimeout,
    );
    token = service.token;
    receipt.hostPort = service.port;
    web = await wait(
      async () => {
        if (host!.exitCode !== null) throw new Error(`Source host exited: ${hostLog.slice(-3000)}`);
        return /Browser: (http:\/\/127\.0\.0\.1:\d+)/.exec(hostLog)?.[1];
      },
      "source web origin",
      startupTimeout,
    );
    web = new URL(scenario.path({ revit: values.revit, thread: leaseThread }), web).href;
    receipt.web = web;
    await save();
    // A bound Vite port precedes its first SSR import. Keep cold compilation outside
    // the CDP command deadline; this checks server readiness, never browser acceptance.
    const documentStart = Date.now();
    documentAbort = new AbortController();
    const document = await fetch(web, {
      signal: AbortSignal.any([AbortSignal.timeout(startupTimeout), documentAbort.signal]),
    });
    const html = await document.text();
    documentAbort = undefined;
    receipt.documentReady = {
      url: web,
      status: document.status,
      elapsedMs: Date.now() - documentStart,
      bytes: Buffer.byteLength(html),
    };
    await save();
    if (
      !document.ok ||
      !document.headers.get("content-type")?.includes("text/html") ||
      !/<html\b/i.test(html)
    )
      throw new Error(`Source document readiness failed: HTTP ${document.status}`);
    browser = await openBrowser({
      mode: scenario.headless && !values["app-window"] ? "headless" : "visible",
      // The journey minimizes a real window. Its wide layout checks resize the page via CDP.
      ...(conversation && { viewport: { width: 960, height: 640 } }),
      ...(values["app-window"] && { app: web, viewport: { width: 1280, height: 800 } }),
      home: env.PE_BROWSER_HOME,
      args: [
        "--disable-background-timer-throttling",
        "--disable-renderer-backgrounding",
        "--disable-backgrounding-occluded-windows",
        ...(values["app-window"] ? ["--force-device-scale-factor=1"] : []),
      ],
    });
    port = Number(new URL(browser.info.endpoint).port);
    receipt.browser = browser.info.id;
    receipt.browserInfo = browser.info;
    receipt.browserPort = port;
    const ownedPage = await browser.page(
      values["app-window"] ? { targetId: browser.info.targetId } : undefined,
    );
    target = ownedPage.targetId;
    await ownedPage.release();
  }
  receipt.web = web!;
  receipt.browserPort = port;
  receipt.target = target!;
  await save();
  const testEnv = {
    ...env,
    CDP_PORT: String(port),
    CDP_TARGET: target!,
    E2E_WEB: web!,
    WEB_BASE_URL: conversation ? new URL(web!).origin : web!,
    CHAOS_LANE: values.attached && !new URL(web!).searchParams.has("demo") ? "host" : "demo",
    CHAOS_SEED: values.seed,
    CHAOS_REQUIRE: values.require,
    CHAOS_PRODUCT_ROOT: source,
    CHAOS_RESULT_PATH: journeyResultPath,
    E2E_RESULT_PATH: journeyResultPath,
  };
  testProcess = spawn(
    process.execPath,
    [
      "node_modules/vite-plus/bin/vp",
      "test",
      "run",
      "--config",
      scenario.config,
      ...(values.test ? ["--testNamePattern", values.test] : []),
    ],
    {
      cwd: testTs,
      env: testEnv,
      stdio: "inherit",
      windowsHide: true,
    },
  );
  const code = await new Promise<number>((done, reject) => {
    const timer = setTimeout(
      () => {
        void stopOwned(testProcess!).catch((error) => receipt.cleanup.push(String(error)));
        reject(new Error("Vitest process deadline exceeded"));
      },
      values.revit ? 1_800_000 : 360_000,
    );
    testProcess!.once("error", (error) => {
      clearTimeout(timer);
      reject(error);
    });
    testProcess!.once("exit", (code) => {
      clearTimeout(timer);
      done(code ?? 1);
    });
  });
  process.exitCode = code;
  receipt.result =
    code === 0
      ? conversation || scenario.revit
        ? "PROVEN_BROWSER_SOURCE"
        : (JSON.parse(await readFile(journeyResultPath, "utf8")) as { result: string }).result
      : "failed";
} catch (error) {
  receipt.result = String(error);
  process.exitCode = 1;
  console.error(error);
} finally {
  if (testProcess && testProcess.exitCode === null && testProcess.signalCode === null) {
    await stopOwned(testProcess).catch((error) => {
      receipt.cleanup.push(String(error));
      process.exitCode = 1;
    });
  }
  try {
    if (browser) {
      await browser.close().then(
        () => receipt.cleanup.push(`stopped owned browser ${browser!.info.id}`),
        (error) => {
          receipt.cleanup.push(String(error));
          process.exitCode = 1;
        },
      );
    }
  } catch (error) {
    receipt.cleanup.push(`Chrome cleanup: ${String(error)}`);
    process.exitCode = 1;
  }
  try {
    if (host) {
      if (token && receipt.hostPort)
        await fetch(`http://127.0.0.1:${receipt.hostPort}/admin/shutdown`, {
          method: "POST",
          headers: { "x-pe-service-token": token },
          signal: AbortSignal.timeout(10_000),
        }).catch((error) => receipt.cleanup.push(`shutdown request: ${String(error)}`));
      await exited(host, 15_000).catch(async () => {
        receipt.cleanup.push("Host graceful shutdown deadline exceeded; disconnecting owned IPC");
        if (host!.connected) host!.disconnect();
        await exited(host!, 5000).catch(() => undefined);
        await stopOwned(host!).catch((error) => {
          receipt.cleanup.push(String(error));
          process.exitCode = 1;
        });
      });
      receipt.cleanup.push(
        `owned source host ${host.pid} exited=${host.exitCode ?? host.signalCode}`,
      );
      if (host.exitCode !== 0) {
        process.exitCode = 1;
        receipt.result = `failed: owned source host exited=${host.exitCode ?? host.signalCode}`;
      }
    }
  } catch (error) {
    receipt.cleanup.push(`Host cleanup: ${String(error)}`);
    process.exitCode = 1;
  }
  if (!values.revit && receipt.home) {
    try {
      await cp(receipt.home, join(dir, "home"), { recursive: true });
      await rm(receipt.home, { recursive: true, force: true });
      receipt.cleanup.push(`archived home to ${join(dir, "home")}; removed ${receipt.home}`);
    } catch (error) {
      receipt.cleanup.push(`Home archival or cleanup: ${String(error)}`);
      process.exitCode = 1;
    }
  }
  process.removeListener("SIGINT", interrupt);
  process.removeListener("SIGTERM", interrupt);
  if (trayMonitor) clearInterval(trayMonitor);
  if (receipt.tray) {
    receipt.tray.after = await trayHash().catch((error) => {
      receipt.tray!.changed = true;
      receipt.cleanup.push(`Tray final observation: ${String(error)}`);
      return null;
    });
    receipt.tray.changed ||= receipt.tray.after !== receipt.tray.before;
    if (receipt.tray.changed) {
      process.exitCode = 1;
      receipt.result = "failed: shared tray bytes changed during owned --no-tray run";
    }
  }
  await save();
  console.log(`Route journey custody: ${dir}`);
}
