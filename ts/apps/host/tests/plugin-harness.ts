import { once } from "node:events";
import { existsSync } from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { resolve } from "node:path";
import type { Duplex } from "node:stream";
import { pathToFileURL } from "node:url";
import { expect } from "vite-plus/test";
import { WebSocketServer } from "ws";
import type {
  T3McpSession,
  T3PluginAuthResult,
  T3PluginHost,
  T3RunLifecycleEvent,
} from "../src/plugin.ts";

export const pluginBundlePath = resolve(import.meta.dirname, "../dist/pe-plugin.mjs");

type PluginModule = {
  default: (host: T3PluginHost) => Promise<void> | void;
};

let cachedPluginModule: Promise<PluginModule> | undefined;
export function loadBundledPlugin(): Promise<PluginModule> {
  expect(
    existsSync(pluginBundlePath),
    `Run 'pnpm --dir ts --filter @pe/host build:plugin' before testing (${pluginBundlePath})`,
  ).toBe(true);
  cachedPluginModule ??= import(pathToFileURL(pluginBundlePath).href).then((mod) => {
    expect(typeof (mod as PluginModule).default).toBe("function");
    return mod as PluginModule;
  });
  return cachedPluginModule;
}

/**
 * A stand-in for the T3 server: it offers the plugin contract and answers every path Pe does not
 * claim itself, as `t3` when given (a page under `/_t3/`), else as a JSON receipt naming the owner.
 */
export function createMockPluginServer(
  getAuth: (req: IncomingMessage) => T3PluginAuthResult,
  t3?: (req: IncomingMessage, res: ServerResponse) => boolean,
) {
  const httpHandlers: Array<(req: IncomingMessage, res: ServerResponse) => boolean> = [];
  const wsHandlers: Array<(req: IncomingMessage, socket: Duplex, head: Buffer) => boolean> = [];
  const listeningCbs: Array<(info: { host: string; port: number }) => void> = [];
  const shutdownCbs: Array<() => void | Promise<void>> = [];
  const authSeen: string[] = [];
  const mcpServers: Array<{ name: string; path: string }> = [];
  const agents: Array<Parameters<T3PluginHost["registerAgent"]>[0]> = [];
  /** T3's per-thread bearers and what each names now; tests move turns by editing this. */
  const mcpSessions = new Map<string, T3McpSession>();
  const lifecycle: Array<(event: T3RunLifecycleEvent) => void> = [];
  /** What `issueDesktopSession` hands out; undefined stands for T3 outside desktop mode. */
  const desktop = { cookies: undefined as string[] | undefined, issued: 0 };
  let shutdownRequested = 0;

  const host: T3PluginHost = {
    registerHttpHandler: (handler) => void httpHandlers.push(handler),
    registerWsUpgrade: (handler) => void wsHandlers.push(handler),
    authenticateRequest: async (req) => {
      authSeen.push(req.url ?? "");
      return getAuth(req);
    },
    registerMcpServer: (spec) => void mcpServers.push({ ...spec }),
    registerAgent: (agent) => void agents.push(agent),
    resolveMcpSession: async (bearer) => mcpSessions.get(bearer),
    onRunLifecycle: (cb) => void lifecycle.push(cb),
    hasLiveRun: () => false,
    issueDesktopSession: async () => {
      if (!desktop.cookies) return undefined;
      desktop.issued += 1;
      return desktop.cookies;
    },
    onListening: (cb) => void listeningCbs.push(cb),
    onShutdown: (cb) => void shutdownCbs.push(cb),
    requestShutdown: () => {
      shutdownRequested += 1;
    },
    providerInstances: fakeProviderInstances(),
  };

  const t3Wss = new WebSocketServer({ noServer: true });
  t3Wss.on("connection", (ws) => {
    ws.send(JSON.stringify({ owner: "t3-ws" }));
  });

  const server = createServer((req, res) => {
    for (const handler of httpHandlers) {
      if (handler(req, res)) return;
    }
    if (t3?.(req, res)) return;
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ owner: "t3-host", url: req.url }));
  });
  server.on("upgrade", (req, socket, head) => {
    for (const handler of wsHandlers) {
      if (handler(req, socket, head)) return;
    }
    if (req.url === "/ws") {
      t3Wss.handleUpgrade(req, socket, head, (ws) => t3Wss.emit("connection", ws, req));
      return;
    }
    socket.destroy();
  });

  let shutdownDone = false;
  const closeAll = async () => {
    if (shutdownDone) return;
    shutdownDone = true;
    for (const cb of shutdownCbs) await cb();
    for (const client of t3Wss.clients) client.terminate();
    await new Promise<void>((resolve) => t3Wss.close(() => resolve()));
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  };

  return {
    host,
    server,
    httpHandlers,
    wsHandlers,
    listeningCbs,
    shutdownCbs,
    authSeen,
    mcpServers,
    agents,
    mcpSessions,
    desktop,
    emitRun(event: T3RunLifecycleEvent) {
      for (const cb of lifecycle) cb(event);
    },
    get shutdownRequested() {
      return shutdownRequested;
    },
    async listen() {
      server.listen(0, "127.0.0.1");
      await once(server, "listening");
      const address = server.address();
      if (!address || typeof address === "string") throw Error("Expected TCP loopback address");
      return { port: address.port, base: `http://127.0.0.1:${address.port}` };
    },
    fireListening(port: number) {
      for (const cb of listeningCbs) cb({ host: "127.0.0.1", port });
    },
    closeAll,
  };
}

/** T3's provider-instance seam in memory: upsert and remove by id, like `updateProviderInstance`. */
function fakeProviderInstances(initial: Record<string, unknown> = {}) {
  const instances = structuredClone(initial);
  return {
    instances,
    read: async () => structuredClone(instances),
    apply: async (mutations: readonly unknown[]) => {
      for (const mutation of mutations as {
        operation: string;
        instanceId: string;
        instance?: unknown;
      }[])
        if (mutation.operation === "remove") delete instances[mutation.instanceId];
        else instances[mutation.instanceId] = structuredClone(mutation.instance);
      return structuredClone(instances);
    },
  };
}
