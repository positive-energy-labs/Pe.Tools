/**
 * Runs the single server from this checkout: the T3 server (`t3-pe`) with the Pe host plugin and
 * the built Pe web app loaded into it (ADR 0067, Contract 4).
 *
 *   node apps/host/scripts/run-t3-pe.ts [--t3-dir <p3 checkout>] [--port <n>] [--base-dir <dir>] [--dev <url>]
 *
 * The published runtime is staged on first use. Build the Pe plugin and web app before running.
 * The server runs in desktop mode: a fresh secret goes to it on stdin (never argv, env, disk
 * or logs), so this machine's own browser is signed in through Pe's sign-in door with no pairing. Everything else in the environment (`PE_TOOLS_PRODUCT_HOME`, `PE_HOST_LANE`, ...) passes
 * through untouched.
 */
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { preparePinnedT3Runtime } from "./stage-t3-runtime.mjs";

const { values } = parseArgs({
  options: {
    "t3-dir": { type: "string" },
    port: { type: "string" },
    "base-dir": { type: "string" },
    dev: { type: "string" },
    help: { type: "boolean", short: "h" },
  },
});

const usage = `Usage: node apps/host/scripts/run-t3-pe.ts [--t3-dir <path>] [--port <n>] [--base-dir <dir>] [--dev <url>]

  --t3-dir <path>    Use a built p3 checkout for co-development. Default: the Windows x64 runtime
                     pinned by product.payloads.json, downloaded and verified on first use.
  --port <n>         Port for the one listener; T3's default (3773) when omitted.
  --base-dir <dir>   T3's own state directory (threads, auth); T3's default when omitted.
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
const t3Dir = values["t3-dir"];
if (t3Dir !== undefined && !t3Dir.trim()) fail("--t3-dir requires a p3 checkout path.");

const port = values.port === undefined ? undefined : Number(values.port);
if (port !== undefined && !(Number.isInteger(port) && port > 0 && port < 65536))
  fail(`--port must be a port number (got ${JSON.stringify(values.port)}).`);

/** Each input the server needs, and the one command that produces it. */
const runtime = t3Dir
  ? { directory: resolve(t3Dir, "apps", "server"), revision: undefined }
  : await preparePinnedT3Runtime().catch((error: Error) => fail(error.message));
const bundledT3Web = join(runtime.directory, "dist", "client", "index.html");
const inputs = {
  server: {
    path: join(runtime.directory, "dist", "bin.mjs"),
    make: "build the server in the p3 checkout",
  },
  t3Web: {
    path:
      t3Dir && !existsSync(bundledT3Web)
        ? resolve(t3Dir, "apps", "web", "dist", "index.html")
        : bundledT3Web,
    make: "T3CODE_WEB_BASE=/_t3/ vp build in the p3 checkout's apps/web",
  },
  plugin: {
    path: join(hostDir, "dist", "pe-plugin.mjs"),
    make: "pnpm --dir ts --filter @pe/host build:plugin",
  },
  web: {
    path: join(hostDir, "..", "web", "dist", "client"),
    make: "PE_WEB_CHECKOUT_HOST=1 pnpm --dir ts --filter @pe/web build",
  },
};
for (const { path, make } of Object.values(inputs))
  if (!existsSync(path)) fail(`${path} is missing (${make}).`);

// The built web app names the one host it talks to, and that host refuses any other name. Here the
// host is this checkout's own, so a build made for the installed host would draw and then be
// refused on every call.
const { createJiti } = await import("jiti");
const { checkoutRootFrom, sourceHostServiceName } = await createJiti(import.meta.url).import<
  typeof import("@pe/host-contracts/node/service-identity")
>("@pe/host-contracts/node/service-identity");
const service = sourceHostServiceName(checkoutRootFrom(hostDir)!);
const ownerFile = join(inputs.web.path, "pe-web-build.json");
const built = existsSync(ownerFile)
  ? (JSON.parse(readFileSync(ownerFile, "utf8")) as { service?: string }).service
  : undefined;
if (built !== service)
  fail(
    `the web build at ${inputs.web.path} is for host ${JSON.stringify(built ?? "unknown")}, not this checkout's ${JSON.stringify(service)} (${inputs.web.make}).`,
  );

// T3 under the plugin lives at /_t3/; a web build for / would load blank (T3 refuses it too).
if (!readFileSync(inputs.t3Web.path, "utf8").includes('src="/_t3/assets/'))
  fail(`${inputs.t3Web.path} is not built for /_t3/ (${inputs.t3Web.make}).`);

const listen = port ?? 3773;
const baseDir = values["base-dir"] ? resolve(values["base-dir"]) : undefined;
const args = [
  inputs.server.path,
  "serve",
  "--port",
  String(listen),
  ...(baseDir ? ["--base-dir", baseDir] : []),
  "--bootstrap-fd",
  "0",
];
const env = {
  ...process.env,
  T3CODE_PLUGIN_ENTRY: inputs.plugin.path,
  // The dev lane's static web root (src/static-spa.ts).
  PE_TOOLS_WEB_DIST: inputs.web.path,
  ...(values.dev ? { VITE_DEV_SERVER_URL: values.dev } : {}),
};

console.log(
  [
    `run-t3-pe: ${process.execPath} ${args.join(" ")}`,
    ...(runtime.revision ? [`  Pinned p3 revision: ${runtime.revision}`] : []),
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

const child = spawn(process.execPath, args, { env, stdio: ["pipe", "inherit", "inherit"] });
// T3's desktop envelope (DesktopBackendBootstrap). It reads fd 0 once and closes it; T3 derives
// the rotating owner token from the secret, and only Pe's loopback sign-in door asks for one.
child.stdin!.end(
  JSON.stringify({
    mode: "desktop",
    noBrowser: true,
    port: listen,
    host: "127.0.0.1",
    ...(baseDir ? { t3Home: baseDir } : {}),
    desktopBootstrapToken: "derived-from-secret",
    desktopBootstrapSecret: randomBytes(32).toString("base64url"),
    tailscaleServeEnabled: false,
    tailscaleServePort: 443,
  }) + "\n",
);
for (const signal of ["SIGINT", "SIGTERM"] as const) process.on(signal, () => child.kill(signal));
child.on("error", (error) => fail(`the T3 server did not start: ${error.message}`));
child.on("exit", (code, signal) => process.exit(code ?? (signal ? 1 : 0)));
