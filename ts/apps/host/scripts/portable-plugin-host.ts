import { createServer } from "node:http";
import { once } from "node:events";
import { pathToFileURL } from "node:url";
import type registerPePlugin from "../src/plugin.ts";
import type { T3PluginHost } from "../src/plugin.ts";

const port = Number(process.argv[2]);
const entry = process.env.T3CODE_PLUGIN_ENTRY;
if (!entry || !Number.isInteger(port) || port < 0 || port > 65535)
  throw Error("The checkout launcher must supply a plugin and loopback port.");

const server = createServer();
const listening: Parameters<T3PluginHost["onListening"]>[0][] = [];
const shutdown: Parameters<T3PluginHost["onShutdown"]>[0][] = [];
let stopping: Promise<void> | undefined;
const stop = () =>
  (stopping ??= (async () => {
    const closed = new Promise<void>((done) => server.close(() => done()));
    try {
      for (const close of shutdown) await close();
    } finally {
      server.closeAllConnections();
      await closed;
      if (process.connected) process.disconnect?.();
    }
  })());
const unavailable = async () => {
  throw Error("Provider settings require a p3 runtime.");
};
const noPea = async () => {
  throw Error("This host has no Pea. Restart it with --t3-dir <built p3 checkout> to run one.");
};
const register: typeof registerPePlugin = (await import(pathToFileURL(entry).href)).default;
await register({
  registerHttpHandler: (handle) =>
    server.on("request", (req, res) => {
      if (!handle(req, res)) res.writeHead(404).end();
    }),
  registerWsUpgrade: (handle) =>
    server.on("upgrade", (req, socket, head) => {
      if (!handle(req, socket, head)) socket.destroy();
    }),
  authenticateRequest: async ({ headers }) => ({
    kind:
      headers.authorization !== undefined ||
      /(?:^|;\s*)t3_session(?:_[^=;]*)?=/.test(headers.cookie ?? "")
        ? "rejected"
        : "absent",
  }),
  resolveMcpSession: async () => undefined,
  issueDesktopSession: async () => undefined,
  onRunLifecycle() {},
  hasLiveRun: () => false,
  registerAgent() {},
  registerMcpServer() {},
  providerInstances: { read: unavailable, apply: unavailable },
  threads: { read: async () => [], run: noPea },
  onListening: (cb) => listening.push(cb),
  onShutdown: (cb) => shutdown.push(cb),
  requestShutdown: () => {
    void stop();
  },
});
server.listen(port, "127.0.0.1");
await once(server, "listening");
const address = server.address();
if (!address || typeof address === "string") throw Error("No TCP port available.");
for (const notify of listening) notify({ host: "127.0.0.1", port: address.port });
for (const signal of ["SIGTERM", "SIGINT"] as const)
  process.once(signal, () => {
    void stop();
  });
