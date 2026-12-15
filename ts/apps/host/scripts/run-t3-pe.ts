/**
 * Launch the Pe plugin on T3 with a checkout frontend, backend only, or bundled Pe web.
 * T3 reads its desktop bootstrap secret from stdin. The checkout launcher owns the
 * child processes and the plugin owns the Pe service receipt.
 */
import { webClient } from "../../../scripts/web-paths.ts";
import { createJiti } from "jiti";
import { spawn } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import { once } from "node:events";
import { existsSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { parseArgs } from "node:util";
import type * as ServiceCredentials from "@pe/host-contracts/node/service-credentials";
import { preparePinnedT3Runtime } from "./stage-t3-runtime.mjs";

const { values } = parseArgs({
  options: {
    "t3-dir": { type: "string" },
    port: { type: "string" },
    "base-dir": { type: "string" },
    dev: { type: "string" },
    frontend: { type: "boolean" },
    "no-web": { type: "boolean" },
    "no-revit": { type: "boolean" },
    "no-tray": { type: "boolean" },
    "take-over-host": { type: "boolean" },
    open: { type: "boolean" },
    show: { type: "boolean" },
    help: { type: "boolean", short: "h" },
  },
});

const usage = `Usage: node apps/host/scripts/run-t3-pe.ts [--t3-dir <path>] [--port <n>] [--base-dir <dir>] [--dev <url>]

  --t3-dir <path>    Use a built p3 checkout for co-development. Default: the Windows x64 runtime
                     pinned by product.payloads.json. Other platforms use a local plugin host.
  --port <n>         The SDK chooses the checkout port unless one is specified.
  --base-dir <dir>   T3 stores threads and auth under this directory. Defaults to this checkout's
                     folder under %LOCALAPPDATA%\\pe-tools-dev\\t3 (Linux: ~/.local/state/pe-tools-dev/t3).
  --frontend         Start the checkout Vite frontend once the plugin holds the service claim.
  --no-web           Start only the backend. PE_NO_WEB=1 also selects this mode.
  --take-over-host   Gracefully replace the host serving this checkout.
  --open             Open the native window for the running or newly claimed checkout host.
  --dev <url>        T3's web dev server (Vite), for hot reload under /_t3/. Start it yourself in
                     the T3 checkout; this only tells the server where it is.`;

if (values.help) {
  console.log(usage);
  process.exit(0);
}

const fail = (message: string): never => {
  console.error(`run-t3-pe: ${message}\n\n${usage}`);
  process.exit(2);
};

const hostDir = resolve(import.meta.dirname, "..");
const noWeb = values["no-web"] || process.env.PE_NO_WEB === "1";
const frontend = values.frontend && !noWeb;
const source = frontend || noWeb;
const t3Dir = values["t3-dir"] ?? process.env.T3CODE_PE_DIR;
if (t3Dir !== undefined && !t3Dir.trim()) fail("--t3-dir requires a p3 checkout path.");

const port = values.port === undefined ? undefined : Number(values.port);
if (port !== undefined && !(Number.isInteger(port) && port > 0 && port < 65536))
  fail(`--port must be a port number (got ${JSON.stringify(values.port)}).`);

/** Each input the server needs, and the one command that produces it. */
const runtime = t3Dir
  ? { directory: resolve(t3Dir, "apps", "server"), revision: undefined }
  : process.platform === "win32"
    ? await preparePinnedT3Runtime().catch((error: Error) => fail(error.message))
    : undefined;
const bundledT3Web = runtime && join(runtime.directory, "dist", "client", "index.html");
const t3Web =
  t3Dir && bundledT3Web && !existsSync(bundledT3Web)
    ? resolve(t3Dir, "apps", "web", "dist", "index.html")
    : bundledT3Web;
const inputs = {
  server: {
    path: runtime
      ? join(runtime.directory, "dist", "bin.mjs")
      : join(hostDir, "scripts", "portable-plugin-host.ts"),
    make: "build the server in the p3 checkout",
  },
  plugin: {
    path: source ? join(hostDir, "src", "plugin.ts") : join(hostDir, "dist", "pe-plugin.mjs"),
    make: "pnpm --dir ts --filter @pe/host build:plugin",
  },
  web: {
    path: process.env.PE_TOOLS_WEB_DIST?.trim() || webClient,
    make: "PE_WEB_CHECKOUT_HOST=1 pnpm --dir ts --filter @pe/web build",
  },
};
for (const { path, make } of [
  inputs.server,
  ...(t3Web ? [{ path: t3Web, make: "build the p3 web app with T3CODE_WEB_BASE=/_t3/" }] : []),
  inputs.plugin,
  ...(source ? [] : [inputs.web]),
])
  if (!existsSync(path)) fail(`${path} is missing (${make}).`);

// The built web app names the one host it talks to, and that host refuses any other name. Here the
// host is this checkout's own, so a build made for the installed host would draw and then be
// refused on every call.
process.env.PE_LANE ??= "dev";
const jiti = createJiti(import.meta.url);
const { resolveDesktopHostConfig } = await jiti.import<typeof import("../src/desktop-config.ts")>(
  "../src/desktop-config.ts",
);
const { serviceCredentials, serviceFilePath } = await jiti.import<typeof ServiceCredentials>(
  "@pe/host-contracts/node/service-credentials",
);
const { chooseServicePort } = await jiti.import<typeof import("@pe/revit-client/pe-service-host")>(
  "@pe/revit-client/pe-service-host",
);
const { hostProcessIdentity } = await jiti.import<typeof import("@pe/host-contracts/contracts")>(
  "@pe/host-contracts/contracts",
);
if (values["no-revit"]) process.env.PE_DEV_NO_REVIT = "1";
const config = resolveDesktopHostConfig();
if (
  config.lane !== "dev" ||
  !config.sourceRoot ||
  resolve(config.sourceRoot) !== resolve(hostDir, "../../..")
)
  fail("The source launcher requires this checkout's dev identity.");
if (!source) {
  const ownerFile = join(inputs.web.path, "pe-web-build.json");
  const built = existsSync(ownerFile)
    ? (JSON.parse(readFileSync(ownerFile, "utf8")) as { service?: string }).service
    : undefined;
  if (built !== config.serviceName)
    fail(
      `the web build at ${inputs.web.path} is for host ${JSON.stringify(built ?? "unknown")}, expected ${config.serviceName} (${inputs.web.make}).`,
    );
}

// T3 under the plugin lives at /_t3/; a web build for / would load blank (T3 refuses it too).
if (t3Web && !readFileSync(t3Web, "utf8").includes('src="/_t3/assets/'))
  fail(`${t3Web} is not built for /_t3/. Rebuild the p3 web app with T3CODE_WEB_BASE=/_t3/.`);

// T3's desktop bootstrap requires a concrete port. The SDK chooses the remembered port
// when free. Its zero result means bind elsewhere before attempting the claim.
const installedPort = Number(new URL(hostProcessIdentity.defaultHostBaseUrl).port);
if (port === installedPort) fail("This port is reserved for the installed host.");
async function probePort(port: number) {
  const probe = createServer().listen({ port, host: "127.0.0.1", exclusive: true });
  await once(probe, "listening");
  try {
    const address = probe.address();
    if (!address || typeof address === "string") throw Error("No TCP port available.");
    return address.port;
  } finally {
    await new Promise<void>((done) => probe.close(() => done()));
  }
}
let listen = port ?? (await chooseServicePort(config.rootPath, config.serviceName, 0));
if (!listen || listen === installedPort) listen = await probePort(0);

const { devT3Home, runtimeOwnerRejection } = await jiti.import<
  typeof import("@pe/host-contracts/node/service-identity")
>("@pe/host-contracts/node/service-identity");
// T3's own data sits outside the checkout (T3 makes no scratch folder inside a Git repository);
// the rest of the dev state stays in the checkout's `.artifacts/pe-tools`.
const checkout = resolve(hostDir, "../../..");
const devT3 = devT3Home(checkout);
if (!values["base-dir"]) {
  mkdirSync(devT3, { recursive: true });
  writeFileSync(join(devT3, "checkout"), checkout);
}
const baseDir = values["base-dir"] ? resolve(values["base-dir"]) : join(devT3, config.serviceName);
const args = [
  ...(source ? ["--import", import.meta.resolve("tsx")] : []),
  inputs.server.path,
  ...(runtime
    ? ["serve", "--port", String(listen), "--base-dir", baseDir, "--bootstrap-fd", "0"]
    : [String(listen)]),
];
const env = {
  ...process.env,
  // This child has its own T3 home and lifecycle even when launched from a T3 terminal.
  T3_BOOT_SERVICE_UNIT: undefined,
  T3_SERVICE_LAUNCHER_CONTEXT: undefined,
  T3CODE_HOME: baseDir,
  T3CODE_PLUGIN_ENTRY: inputs.plugin.path,
  // The dev lane's static web root (src/static-spa.ts).
  PE_TOOLS_WEB_DIST: source ? undefined : inputs.web.path,
  PE_DEV_FRONTEND: frontend ? "1" : undefined,
  PE_DEV_NO_TRAY: values["no-tray"] ? "1" : undefined,
  PE_DEV_SUPERVISED: "1",
  PE_DEV_NO_REVIT: config.revit ? undefined : "1",
  PE_DEV_TAKE_OVER_HOST: values["take-over-host"] ? "1" : undefined,
  ...(values.dev ? { VITE_DEV_SERVER_URL: values.dev } : {}),
};

console.log(
  [
    `run-t3-pe: ${process.execPath} ${args.join(" ")}`,
    ...(runtime?.revision ? [`  Pinned p3 revision: ${runtime.revision}`] : []),
    `  T3CODE_PLUGIN_ENTRY=${env.T3CODE_PLUGIN_ENTRY}`,
    `  PE_TOOLS_WEB_DIST=${env.PE_TOOLS_WEB_DIST}`,
    ...(values.dev
      ? [
          `  VITE_DEV_SERVER_URL=${values.dev}`,
          `  Hot reload under /_t3/ needs T3's web dev server running at ${values.dev}.`,
        ]
      : []),
  ].join("\n"),
);

const { reveal } = await jiti.import<typeof import("@pe/host-contracts/credential-read")>(
  "@pe/host-contracts/credential-read",
);
type ServiceFile = import("@pe/host-contracts/node/service-credentials").ServiceFile;
async function requestFromOwner(
  owner: ServiceFile,
  action: typeof hostProcessIdentity.shutdownPath | "/admin/window",
) {
  const mismatch = runtimeOwnerRejection(config, { ...owner, serviceName: config.serviceName });
  if (mismatch) throw Error(mismatch);
  const response = await fetch(`http://127.0.0.1:${owner.port}${action}`, {
    method: "POST",
    headers: { "x-pe-service-token": reveal(owner.token) },
    redirect: "error",
    signal: AbortSignal.timeout(action === "/admin/window" ? 65_000 : 5_000),
  });
  await response.body?.cancel();
  if (!response.ok)
    throw Error(`The checkout service refused ${action} (HTTP ${response.status}).`);
}
if (values.open) {
  const live = await serviceCredentials.discoverService(config.rootPath, config.serviceName);
  if (live) {
    await requestFromOwner(live, "/admin/window");
    process.exit(0);
  }
}
// T3 takes its database lock before it loads the plugin. For an explicit takeover, retire
// the verified incumbent first under the SDK supervisor lease and pass that lease to the
// actual serving process. The plugin alone publishes a new owner after it has bound.
async function prepareTakeover() {
  const { rootPath, serviceName } = config;
  const incumbent = await serviceCredentials.discoverService(rootPath, serviceName);
  if (!incumbent) return;
  const path = serviceFilePath(rootPath, serviceName).replace(/\.json$/, ".lock");
  const token = randomUUID();
  const lease = JSON.stringify({ pid: process.pid, token, acquiredUtc: new Date().toISOString() });
  const inherited =
    process.env.PE_SERVICE_LEASE_TOKEN &&
    process.env.PE_SERVICE_LEASE_PATH &&
    existsSync(path) &&
    JSON.parse(readFileSync(path, "utf8")).token === process.env.PE_SERVICE_LEASE_TOKEN;
  console.log(`Taking over checkout service ${serviceName}`);
  if (!inherited) {
    const deadline = Date.now() + 90_000;
    let waiting = false;
    while (true) {
      assertParentConnected();
      try {
        writeFileSync(path, lease, { flag: "wx", mode: 0o600 });
        break;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "EEXIST" || Date.now() >= deadline)
          throw error;
        // A supervisor can die at any point in the wait. The SDK reconciles its lease.
        await serviceCredentials.sweepDeadServiceFiles(rootPath, { prefix: serviceName });
        if (!waiting) console.log("Waiting for checkout supervisor lease");
        waiting = true;
        await delay(100);
      }
    }
  }
  function release() {
    process.off("exit", release);
    // An inherited lease still belongs to the outer SDK supervisor.
    if (!inherited && existsSync(path) && readFileSync(path, "utf8") === lease) unlinkSync(path);
  }
  process.once("exit", release);
  try {
    const current = await serviceCredentials.discoverService(rootPath, serviceName);
    if (current) {
      if (current.instanceId !== incumbent.instanceId)
        throw Error("The checkout service changed during takeover.");
      if (port !== undefined && port !== current.port) await probePort(port);
      assertParentConnected();
      await requestFromOwner(current, hostProcessIdentity.shutdownPath);
      const deadline = Date.now() + 30_000;
      while (true) {
        try {
          process.kill(current.pid, 0);
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code === "ESRCH") break;
          throw error;
        }
        if (Date.now() >= deadline)
          throw Error("The checkout service did not exit after shutdown.");
        await delay(100);
      }
    }
    if (!inherited)
      Object.assign(env, { PE_SERVICE_LEASE_PATH: path, PE_SERVICE_LEASE_TOKEN: token });
    return release;
  } catch (error) {
    release();
    throw error;
  }
}
const supervised = Boolean(process.send);
function assertParentConnected() {
  if (supervised && !process.connected) throw Error("The dev supervisor has exited.");
}
const releaseTakeover = values["take-over-host"] ? await prepareTakeover() : undefined;
assertParentConnected();
const child = spawn(process.execPath, args, {
  cwd: hostDir,
  env,
  stdio: ["pipe", "inherit", "inherit", "ipc"],
  windowsHide: true,
});
console.log(`Plugin host pid=${child.pid}`);
let stopping = false;
let failed = false;
const stop = () => {
  if (stopping) return;
  stopping = true;
  // A disconnect before the plugin loads has no graceful handler yet.
  if (child.exitCode === null && child.signalCode === null) {
    const timeout = setTimeout(() => child.kill("SIGKILL"), 12_000).unref();
    child.once("exit", () => clearTimeout(timeout));
  }
  if (child.connected) child.disconnect();
};
const failChild = (error: Error) => {
  console.error(error.message);
  failed = true;
  stop();
};
child.on("message", (claim) => {
  if (claim === "frontend-failed") return failChild(Error("Checkout frontend exited"));
  if (claim === "retired") {
    if (process.connected) process.send?.("retired");
    stop();
    return;
  }
  if (
    stopping ||
    !claim ||
    typeof claim !== "object" ||
    !("claimed" in claim) ||
    typeof claim.claimed !== "string"
  )
    return;
  releaseTakeover?.();
  if (values.open) {
    void serviceCredentials
      .discoverService(config.rootPath, config.serviceName)
      .then((owner) => {
        if (!owner || owner.instanceId !== claim.claimed)
          throw Error("The new host no longer owns its claim.");
        return requestFromOwner(owner, "/admin/window");
      })
      .catch((error: Error) => console.error(error.message));
  }
});
// T3's desktop envelope (DesktopBackendBootstrap). It reads fd 0 once and closes it; T3 derives
// the rotating owner token from the secret, and only Pe's loopback sign-in door asks for one.
if (runtime)
  child.stdin!.end(
    JSON.stringify({
      mode: "desktop",
      noBrowser: true,
      port: listen,
      host: "127.0.0.1",
      t3Home: baseDir,
      desktopBootstrapToken: "derived-from-secret",
      desktopBootstrapSecret: randomBytes(32).toString("base64url"),
      tailscaleServeEnabled: false,
      tailscaleServePort: 443,
    }) + "\n",
  );
else child.stdin!.end();
for (const signal of ["SIGINT", "SIGTERM"] as const) process.once(signal, stop);
if (supervised) {
  process.once("disconnect", stop);
  if (!process.connected) stop();
}
child.once("error", failChild);
child.once("exit", (code, signal) => {
  releaseTakeover?.();
  stop();
  process.exitCode = failed ? 1 : (code ?? (signal ? 1 : 0));
  if (process.connected) process.disconnect?.();
});
