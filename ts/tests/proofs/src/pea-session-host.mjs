import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { createServer } from "node:http";
import { pathToFileURL } from "node:url";

const entry = process.env.PE_PROOF_PLUGIN_ENTRY;
const bearer = process.env.PE_PROOF_PEA_BEARER;
if (!entry || !bearer) throw Error("PE_PROOF_PLUGIN_ENTRY and PE_PROOF_PEA_BEARER are required.");

const turn = randomUUID();
const server = createServer();
const listening = [];
const shutdown = [];
let stopping;
const stop = () =>
  (stopping ??= (async () => {
    const closed = new Promise((done) => server.close(() => done()));
    try {
      for (const close of shutdown) await close();
    } finally {
      server.closeAllConnections();
      await closed;
      if (process.connected) process.disconnect?.();
    }
  })());
const unavailable = async () => {
  throw Error("Unavailable in proof host.");
};
const register = (await import(pathToFileURL(entry).href)).default;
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
  resolveMcpSession: async (token) =>
    token === bearer
      ? {
          thread: "proof-pea",
          turn,
          stopRequested: false,
          ancestors: [],
          initiatingRole: "owner",
        }
      : undefined,
  issueDesktopSession: async () => undefined,
  onRunLifecycle() {},
  hasLiveRun: () => false,
  registerAgent() {},
  registerMcpServer() {},
  providerInstances: { read: unavailable, apply: unavailable },
  threads: { read: async () => [], run: unavailable },
  onListening: (cb) => listening.push(cb),
  onShutdown: (cb) => shutdown.push(cb),
  requestShutdown: () => {
    void stop();
  },
});
server.listen(0, "127.0.0.1");
await once(server, "listening");
const address = server.address();
if (!address || typeof address === "string") throw Error("No TCP port available.");
for (const notify of listening) notify({ host: "127.0.0.1", port: address.port });
for (const signal of ["SIGTERM", "SIGINT"]) process.once(signal, () => void stop());
process.once("disconnect", () => void stop());
