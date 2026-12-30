import { randomUUID } from "node:crypto";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import type { IncomingMessage, ServerResponse } from "node:http";
import { dirname, join } from "node:path";
import type { Duplex } from "node:stream";
import { NodeWS } from "@effect/platform-node";
import {
  assertValidSessionId,
  BrowserError,
  browserHome,
  discoverDailyDebugEndpoint,
  getBrowserEndpoint,
  isDailyBrowserKind,
  openBrowser,
  resolveRevitBrowserEndpoint,
  type BrowserSession,
  type DailyBrowserKind,
  type SessionInfo,
} from "@pe/browser";
import { observedNodeWebSocket, type WebSocketFrame } from "@pe/runtime/node-websocket";
import { isDirectLoopback } from "./local/plugin-types.ts";

const BrowserRelaySocket = observedNodeWebSocket("Browser relay", "127.0.0.1");
const MAX_BODY_BYTES = 256 * 1024;
const MAX_CDP_FRAME = 256 * 1024 * 1024;
const DEVTOOLS_AUTH_TOKEN_TTL_MS = 30 * 60 * 1000;

type RawWs = InstanceType<typeof BrowserRelaySocket>;

interface DownstreamClient {
  ws: RawWs;
  session: RelaySession;
  cdpSessions: Set<string>;
  closed: boolean;
}

interface InflightCall {
  client: DownstreamClient;
  localId: number;
  method: string;
  targetIdParam?: string;
  sessionIdParam?: string;
}

interface UpstreamConnection {
  endpoint: string;
  upstream: RawWs;
  version: { product?: string; userAgent?: string };
  nextUpstreamId: number;
  inflight: Map<number, InflightCall>;
  sessionOwners: Map<string, DownstreamClient>;
  clients: Set<DownstreamClient>;
  sessions: Set<RelaySession>;
}

interface RelaySession {
  info: SessionInfo;
  conn: UpstreamConnection;
  ownedSession?: BrowserSession;
  clients: Set<DownstreamClient>;
  createdTargets: Set<string>;
}

const flatHeaders = (req: IncomingMessage): Record<string, string | undefined> =>
  Object.fromEntries(
    Object.entries(req.headers).map(([key, value]) => [
      key,
      Array.isArray(value) ? value.join(", ") : value,
    ]),
  );

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  if (res.headersSent) return;
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "cache-control": "no-store",
  });
  res.end(JSON.stringify(body));
}

async function readJsonBody(req: IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk));
    total += buf.byteLength;
    if (total > MAX_BODY_BYTES) {
      throw new BrowserError("InvalidArgument", "Request body too large", { outcome: "not-sent" });
    }
    chunks.push(buf);
  }
  const raw = Buffer.concat(chunks).toString("utf8").trim();
  if (!raw) return {};
  const parsed: unknown = JSON.parse(raw);
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw new BrowserError("InvalidArgument", "Expected JSON object body", { outcome: "not-sent" });
  }
  return parsed as Record<string, unknown>;
}

function frameToString(data: WebSocketFrame): string {
  if (Buffer.isBuffer(data)) return data.toString("utf8");
  if (data instanceof ArrayBuffer) return Buffer.from(data).toString("utf8");
  return Buffer.concat(data).toString("utf8");
}

function normalizeEndpointKey(rawUrl: string): string {
  try {
    const parsed = new URL(rawUrl);
    const host =
      parsed.hostname.toLowerCase() === "localhost" ? "127.0.0.1" : parsed.hostname.toLowerCase();
    return `${parsed.protocol}//${host}:${parsed.port}${parsed.pathname}`;
  } catch {
    return rawUrl.trim();
  }
}

function authTokenStorePath(): string {
  return join(browserHome(), "devtools-auth-tokens.json");
}

async function readDevToolsAuthToken(key: string): Promise<string | undefined> {
  try {
    const raw = await readFile(authTokenStorePath(), "utf8");
    const parsed = JSON.parse(raw) as Record<string, { token?: string; savedAt?: number }>;
    const entry = parsed[key];
    if (!entry?.token || typeof entry.savedAt !== "number") return undefined;
    if (Date.now() - entry.savedAt > DEVTOOLS_AUTH_TOKEN_TTL_MS) return undefined;
    return entry.token;
  } catch {
    return undefined;
  }
}

async function saveDevToolsAuthToken(key: string, token: string): Promise<void> {
  const path = authTokenStorePath();
  const entries: Record<string, { token: string; savedAt: number }> = {};
  const now = Date.now();
  try {
    const raw = await readFile(path, "utf8");
    const parsed = JSON.parse(raw) as Record<string, { token?: string; savedAt?: number }>;
    for (const [k, v] of Object.entries(parsed)) {
      if (
        v?.token &&
        typeof v.savedAt === "number" &&
        now - v.savedAt <= DEVTOOLS_AUTH_TOKEN_TTL_MS
      ) {
        entries[k] = { token: v.token, savedAt: v.savedAt };
      }
    }
  } catch {}
  entries[key] = { token, savedAt: now };
  await mkdir(dirname(path), { recursive: true });
  const tempPath = `${path}.${randomUUID()}.tmp`;
  try {
    await writeFile(tempPath, JSON.stringify(entries, null, 2), { encoding: "utf8", mode: 0o600 });
    await rename(tempPath, path);
  } catch (error) {
    await rm(tempPath, { force: true }).catch(() => undefined);
    throw error;
  }
}

function openUpstreamSocket(
  url: string,
  pending: Set<RawWs>,
  authToken?: string,
): Promise<{ ws: RawWs; issuedToken?: string }> {
  return new Promise((resolveWs, rejectWs) => {
    let issuedToken: string | undefined;
    const ws = new BrowserRelaySocket(url, {
      headers: authToken ? { "X-DevTools-Auth-Token": authToken } : undefined,
      maxPayload: MAX_CDP_FRAME,
      perMessageDeflate: false,
    });
    pending.add(ws);
    ws.once("upgrade", (res: IncomingMessage) => {
      const header = res.headers["x-devtools-auth-token"];
      const value = Array.isArray(header) ? header[0] : header;
      if (typeof value === "string" && value.trim()) issuedToken = value.trim();
    });
    const onOpen = () => {
      pending.delete(ws);
      ws.off("error", onError);
      resolveWs({ ws, issuedToken });
    };
    const onError = (cause: unknown) => {
      pending.delete(ws);
      ws.off("open", onOpen);
      rejectWs(
        new BrowserError("ConnectionFailed", `Failed to connect to browser at ${url}`, {
          endpoint: url,
          outcome: "not-sent",
          cause,
        }),
      );
    };
    ws.once("open", onOpen);
    ws.once("error", onError);
  });
}

function queryVersion(
  ws: RawWs,
  timeoutMs = 10_000,
): Promise<{ product?: string; userAgent?: string }> {
  return new Promise((resolveVer, rejectVer) => {
    const id = 999_999;
    const timer = setTimeout(() => {
      ws.off("message", onMessage);
      rejectVer(
        new BrowserError("Timeout", "Browser.getVersion timed out", { outcome: "unknown" }),
      );
    }, timeoutMs);
    const onMessage = (data: WebSocketFrame) => {
      try {
        const msg = JSON.parse(frameToString(data)) as {
          id?: number;
          result?: { product?: string; userAgent?: string };
        };
        if (msg.id !== id) return;
        clearTimeout(timer);
        ws.off("message", onMessage);
        resolveVer(msg.result ?? {});
      } catch {}
    };
    ws.on("message", onMessage);
    ws.send(JSON.stringify({ id, method: "Browser.getVersion", params: {} }));
  });
}

function endpointPort(endpoint: string): number | undefined {
  try {
    const port = Number(new URL(endpoint).port);
    return Number.isInteger(port) && port > 0 ? port : undefined;
  } catch {
    return undefined;
  }
}

export interface BrowserRelay {
  handleHttp(req: IncomingMessage, res: ServerResponse, port: number): void;
  handleUpgrade(req: IncomingMessage, socket: Duplex, head: Buffer, port: number): void;
  closeAll(): Promise<void>;
}

export function createBrowserRelay(
  holdsServiceToken: (headers: Readonly<Record<string, string | undefined>>) => boolean,
  refusedSession: (launchId: string) => string | null,
): BrowserRelay {
  const entries = new Map<string, RelaySession>();
  const reservedIds = new Set<string>();
  const upstreams = new Map<string, UpstreamConnection>();
  const inflightUpstreams = new Map<string, Promise<UpstreamConnection>>();
  const pendingSockets = new Set<RawWs>();
  let closed = false;
  const wss = new NodeWS.WebSocketServer({
    noServer: true,
    maxPayload: MAX_CDP_FRAME,
    WebSocket: BrowserRelaySocket,
  });

  function isAuthorized(req: IncomingMessage, port: number): boolean {
    const headers = flatHeaders(req);
    return (
      isDirectLoopback(headers, req.socket.remoteAddress, port) &&
      (headers.origin === undefined || headers.origin === `http://127.0.0.1:${port}`) &&
      holdsServiceToken(headers)
    );
  }

  function sendDetachUpstream(conn: UpstreamConnection, cdpSessionId: string) {
    if (conn.upstream.readyState !== 1) return;
    const detachId = ++conn.nextUpstreamId;
    conn.upstream.send(
      JSON.stringify({
        id: detachId,
        method: "Target.detachFromTarget",
        params: { sessionId: cdpSessionId },
      }),
    );
  }

  function wireUpstream(conn: UpstreamConnection) {
    const key = normalizeEndpointKey(conn.endpoint);
    conn.upstream.on("message", (data: WebSocketFrame) => {
      let msg: Record<string, unknown>;
      try {
        msg = JSON.parse(frameToString(data)) as Record<string, unknown>;
      } catch {
        return;
      }

      if (typeof msg.id === "number") {
        const call = conn.inflight.get(msg.id);
        if (!call) return;
        conn.inflight.delete(msg.id);
        const result =
          typeof msg.result === "object" && msg.result !== null
            ? (msg.result as Record<string, unknown>)
            : undefined;
        if (result) {
          if (call.method === "Target.createTarget" && typeof result.targetId === "string") {
            call.client.session.createdTargets.add(result.targetId);
            call.client.session.info.createdTargets = Array.from(
              call.client.session.createdTargets,
            );
          } else if (call.method === "Target.closeTarget" && call.targetIdParam) {
            call.client.session.createdTargets.delete(call.targetIdParam);
            call.client.session.info.createdTargets = Array.from(
              call.client.session.createdTargets,
            );
          } else if (
            call.method === "Target.attachToTarget" &&
            typeof result.sessionId === "string"
          ) {
            if (call.client.closed) {
              sendDetachUpstream(conn, result.sessionId);
              return;
            }
            conn.sessionOwners.set(result.sessionId, call.client);
            call.client.cdpSessions.add(result.sessionId);
          } else if (call.method === "Target.detachFromTarget" && call.sessionIdParam) {
            conn.sessionOwners.delete(call.sessionIdParam);
            call.client.cdpSessions.delete(call.sessionIdParam);
          }
        }
        if (!call.client.closed && call.client.ws.readyState === 1) {
          call.client.ws.send(JSON.stringify({ ...msg, id: call.localId }));
        }
        return;
      }

      const sessionId = typeof msg.sessionId === "string" ? msg.sessionId : undefined;
      const params =
        typeof msg.params === "object" && msg.params !== null
          ? (msg.params as Record<string, unknown>)
          : undefined;

      if (msg.method === "Target.attachedToTarget" && typeof params?.sessionId === "string") {
        const childSessionId = params.sessionId;
        const parentOwner = sessionId ? conn.sessionOwners.get(sessionId) : undefined;
        if (parentOwner) {
          if (parentOwner.closed) {
            sendDetachUpstream(conn, childSessionId);
            return;
          }
          conn.sessionOwners.set(childSessionId, parentOwner);
          parentOwner.cdpSessions.add(childSessionId);
          if (parentOwner.ws.readyState === 1) parentOwner.ws.send(JSON.stringify(msg));
          return;
        }
      }

      if (msg.method === "Target.detachedFromTarget" && typeof params?.sessionId === "string") {
        const detachedId = params.sessionId;
        const owner = conn.sessionOwners.get(detachedId);
        conn.sessionOwners.delete(detachedId);
        owner?.cdpSessions.delete(detachedId);
        if (owner) {
          if (!owner.closed && owner.ws.readyState === 1) owner.ws.send(JSON.stringify(msg));
          return;
        }
      }

      const payload = JSON.stringify(msg);
      if (sessionId) {
        const owner = conn.sessionOwners.get(sessionId);
        if (owner && !owner.closed && owner.ws.readyState === 1) owner.ws.send(payload);
        return;
      }
      for (const client of conn.clients) {
        if (!client.closed && client.ws.readyState === 1) client.ws.send(payload);
      }
    });

    const onUpstreamGone = () => {
      if (upstreams.get(key) === conn) upstreams.delete(key);
      for (const session of Array.from(conn.sessions)) {
        if (entries.get(session.info.id) === session) entries.delete(session.info.id);
        session.info.status = "closed";
        for (const client of session.clients) {
          client.closed = true;
          try {
            client.ws.close(1001, "Upstream browser closed");
          } catch {
            client.ws.terminate();
          }
        }
        session.clients.clear();
        if (!session.info.persistent) void session.ownedSession?.close().catch(() => undefined);
      }
      conn.sessions.clear();
      conn.clients.clear();
      conn.inflight.clear();
      conn.sessionOwners.clear();
    };
    conn.upstream.once("close", onUpstreamGone);
    conn.upstream.once("error", onUpstreamGone);
  }

  async function acquireUpstream(
    upstreamUrl: string,
    timeoutMs: number,
    tokenKey?: string,
  ): Promise<UpstreamConnection> {
    const key = normalizeEndpointKey(upstreamUrl);
    const existing = upstreams.get(key);
    if (existing && existing.upstream.readyState === 1) return existing;

    let pending = inflightUpstreams.get(key);
    if (!pending) {
      const started = (async () => {
        const authKey = tokenKey ?? key;
        const cachedToken = await readDevToolsAuthToken(authKey);
        const { ws: upstream, issuedToken } = await openUpstreamSocket(
          upstreamUrl,
          pendingSockets,
          cachedToken,
        );
        if (issuedToken) {
          await saveDevToolsAuthToken(authKey, issuedToken).catch(() => undefined);
        }
        let version: { product?: string; userAgent?: string };
        try {
          version = await queryVersion(upstream, 10_000);
        } catch (error) {
          upstream.terminate();
          throw error;
        }
        const conn: UpstreamConnection = {
          endpoint: upstreamUrl,
          upstream,
          version,
          nextUpstreamId: 1,
          inflight: new Map(),
          sessionOwners: new Map(),
          clients: new Set(),
          sessions: new Set(),
        };
        if (closed) {
          upstream.terminate();
          throw new BrowserError("HostUnavailable", "Pe.Host stopped during attach", {
            endpoint: upstreamUrl,
            outcome: "not-sent",
          });
        }
        upstreams.set(key, conn);
        wireUpstream(conn);
        return conn;
      })();
      pending = started;
      inflightUpstreams.set(key, started);
      const settled = () => {
        if (inflightUpstreams.get(key) === started) inflightUpstreams.delete(key);
      };
      started.then(settled, settled);
    }
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race([
        pending,
        new Promise<never>((_resolve, reject) => {
          timer = setTimeout(
            () =>
              reject(
                new BrowserError(
                  "Timeout",
                  'The browser has not accepted the connection yet. If it shows an "Allow remote debugging?" prompt, click Allow and attach again. The request stays open, so it asks only once.',
                  { endpoint: upstreamUrl, outcome: "not-sent" },
                ),
              ),
            timeoutMs,
          );
        }),
      ]);
    } finally {
      clearTimeout(timer);
    }
  }

  function wireDownstream(session: RelaySession, ws: RawWs) {
    const conn = session.conn;
    const client: DownstreamClient = { ws, session, cdpSessions: new Set(), closed: false };
    session.clients.add(client);
    conn.clients.add(client);

    ws.on("message", (data: WebSocketFrame) => {
      if (client.closed || conn.upstream.readyState !== 1) return;
      let msg: Record<string, unknown>;
      try {
        msg = JSON.parse(frameToString(data)) as Record<string, unknown>;
      } catch {
        return;
      }
      if (typeof msg.id !== "number" || typeof msg.method !== "string") return;
      const upstreamId = ++conn.nextUpstreamId;
      const params =
        typeof msg.params === "object" && msg.params !== null
          ? (msg.params as Record<string, unknown>)
          : undefined;
      conn.inflight.set(upstreamId, {
        client,
        localId: msg.id,
        method: msg.method,
        targetIdParam: typeof params?.targetId === "string" ? params.targetId : undefined,
        sessionIdParam: typeof params?.sessionId === "string" ? params.sessionId : undefined,
      });
      conn.upstream.send(JSON.stringify({ ...msg, id: upstreamId }));
    });

    const onClientGone = () => {
      if (client.closed) return;
      client.closed = true;
      session.clients.delete(client);
      conn.clients.delete(client);
      for (const [upId, call] of conn.inflight) {
        if (
          call.client === client &&
          call.method !== "Target.attachToTarget" &&
          call.method !== "Target.createTarget"
        ) {
          conn.inflight.delete(upId);
        }
      }
      for (const cdpSessionId of client.cdpSessions) {
        conn.sessionOwners.delete(cdpSessionId);
        sendDetachUpstream(conn, cdpSessionId);
      }
      client.cdpSessions.clear();
    };
    ws.once("close", onClientGone);
    ws.once("error", onClientGone);
  }

  async function closeEntry(id: string): Promise<boolean> {
    const session = entries.get(id);
    if (!session) return false;
    entries.delete(id);
    const conn = session.conn;
    conn.sessions.delete(session);
    session.info.status = "closed";

    for (const client of Array.from(session.clients)) {
      client.closed = true;
      conn.clients.delete(client);
      for (const cdpSessionId of client.cdpSessions) {
        conn.sessionOwners.delete(cdpSessionId);
        sendDetachUpstream(conn, cdpSessionId);
      }
      client.cdpSessions.clear();
      try {
        client.ws.close(1000, "Session closed");
      } catch {
        client.ws.terminate();
      }
    }
    session.clients.clear();

    const shared = session.info.persistent && conn.sessions.size > 0;
    if (session.info.custody === "attached" || shared) {
      if (conn.upstream.readyState === 1) {
        for (const targetId of session.createdTargets) {
          const closeId = ++conn.nextUpstreamId;
          conn.upstream.send(
            JSON.stringify({ id: closeId, method: "Target.closeTarget", params: { targetId } }),
          );
        }
      }
      return true;
    }

    if (conn.upstream.readyState === 1) {
      const closeId = ++conn.nextUpstreamId;
      conn.upstream.send(JSON.stringify({ id: closeId, method: "Browser.close", params: {} }));
      await new Promise((r) => setTimeout(r, 100));
    }
    upstreams.delete(normalizeEndpointKey(conn.endpoint));
    conn.upstream.terminate();
    if (session.ownedSession) {
      await session.ownedSession.close().catch(() => undefined);
    }
    return true;
  }

  async function routeHttp(req: IncomingMessage, res: ServerResponse, port: number): Promise<void> {
    if (!isAuthorized(req, port)) {
      sendJson(res, 403, {
        code: "Forbidden",
        message: "The browser relay needs a local caller that holds this Host's service token.",
      });
      return;
    }
    const url = new URL(req.url ?? "/", `http://127.0.0.1:${port}`);
    const pathname = url.pathname.replace(/\/+$/, "");

    if (req.method === "GET" && pathname === "/pe/browser/sessions") {
      const list = Array.from(entries.values())
        .filter((e) => e.conn.upstream.readyState === 1)
        .map((e) => e.info);
      sendJson(res, 200, { sessions: list });
      return;
    }

    if (req.method === "POST" && pathname === "/pe/browser/attach") {
      const body = await readJsonBody(req);
      const timeoutMs = typeof body.timeoutMs === "number" ? body.timeoutMs : 60_000;
      let upstreamUrl: string;
      let profile = typeof body.profile === "string" ? body.profile : undefined;
      const selectorCount =
        Number(body.endpoint !== undefined) +
        Number(typeof body.revitSession === "string" && body.revitSession.length > 0) +
        Number(Boolean(body.autoConnect));
      if (selectorCount !== 1) {
        throw new BrowserError(
          "InvalidArgument",
          "Specify exactly one of autoConnect, revitSession, or endpoint.",
          { outcome: "not-sent" },
        );
      }
      if (typeof body.revitSession === "string" && profile) {
        throw new BrowserError("InvalidArgument", "Cannot combine revitSession with profile.", {
          outcome: "not-sent",
        });
      }
      let browserKind: DailyBrowserKind | undefined;
      if (body.browser !== undefined) {
        if (!isDailyBrowserKind(body.browser)) {
          throw new BrowserError(
            "InvalidArgument",
            "browser must be one of: chrome, edge, helium, vivaldi.",
            { outcome: "not-sent" },
          );
        }
        browserKind = body.browser;
      }
      if (body.autoConnect) {
        const found = await discoverDailyDebugEndpoint(profile, browserKind);
        upstreamUrl = found.endpoint;
        profile = found.profile;
      } else if (typeof body.revitSession === "string") {
        const refused = refusedSession(body.revitSession);
        if (refused)
          throw new BrowserError("RevitSessionUnavailable", refused, { outcome: "not-sent" });
        upstreamUrl = await resolveRevitBrowserEndpoint(body.revitSession);
      } else {
        upstreamUrl = await getBrowserEndpoint(body.endpoint as string | number);
      }

      const key = normalizeEndpointKey(upstreamUrl);
      const id =
        typeof body.id === "string" && body.id.trim()
          ? assertValidSessionId(body.id)
          : randomUUID().slice(0, 12);

      const conn = await acquireUpstream(upstreamUrl, timeoutMs, profile);

      if (entries.has(id) || reservedIds.has(id)) {
        throw new BrowserError("SessionExists", `Relay session '${id}' already exists.`, {
          outcome: "not-sent",
        });
      }
      reservedIds.add(id);
      try {
        const info: SessionInfo = {
          id,
          custody: "attached",
          mode: "attached",
          status: "active",
          endpoint: `ws://127.0.0.1:${port}/pe/browser/ws/${encodeURIComponent(id)}`,
          upstreamEndpoint: conn.endpoint,
          port: endpointPort(conn.endpoint),
          ...(profile ? { profile } : {}),
          browser: conn.version.product,
          userAgent: conn.version.userAgent,
          viaRelay: true,
          createdAt: new Date().toISOString(),
          createdTargets: [],
        };
        const session: RelaySession = {
          info,
          conn,
          clients: new Set(),
          createdTargets: new Set(),
        };
        if (upstreams.get(key) !== conn) {
          throw new BrowserError("ConnectionFailed", "Upstream browser closed during attach", {
            endpoint: upstreamUrl,
            outcome: "not-sent",
          });
        }
        entries.set(id, session);
        conn.sessions.add(session);
        sendJson(res, 200, info);
        return;
      } finally {
        reservedIds.delete(id);
      }
    }

    if (req.method === "POST" && pathname === "/pe/browser/launch") {
      const body = await readJsonBody(req);
      const id =
        typeof body.id === "string" && body.id.trim()
          ? assertValidSessionId(body.id)
          : randomUUID().slice(0, 12);
      if (entries.has(id) || reservedIds.has(id)) {
        throw new BrowserError("SessionExists", `Relay session '${id}' already exists.`, {
          outcome: "not-sent",
        });
      }
      reservedIds.add(id);
      let owned: BrowserSession | undefined;
      try {
        owned = await openBrowser({
          id,
          mode: body.mode === "visible" ? "visible" : "headless",
          persistent: Boolean(body.persistent),
          profile: typeof body.profile === "string" ? body.profile : undefined,
          profileDirectory:
            typeof body.profileDirectory === "string" ? body.profileDirectory : undefined,
          executablePath: typeof body.executablePath === "string" ? body.executablePath : undefined,
          viewport:
            typeof body.viewport === "object" && body.viewport !== null
              ? (body.viewport as { width: number; height: number })
              : undefined,
          args: Array.isArray(body.args) ? (body.args as string[]) : undefined,
          lifetime: "session",
          direct: true,
        });
        const upstreamUrl = owned.info.endpoint;
        const conn = await acquireUpstream(upstreamUrl, 15_000);
        await owned.disconnect().catch(() => undefined);
        const info: SessionInfo = {
          ...owned.info,
          endpoint: `ws://127.0.0.1:${port}/pe/browser/ws/${encodeURIComponent(id)}`,
          upstreamEndpoint: upstreamUrl,
          viaRelay: true,
        };
        const session: RelaySession = {
          info,
          conn,
          ownedSession: owned,
          clients: new Set(),
          createdTargets: new Set(),
        };
        entries.set(id, session);
        conn.sessions.add(session);
        sendJson(res, 200, info);
        return;
      } catch (error) {
        if (owned) await owned.close().catch(() => undefined);
        throw error;
      } finally {
        reservedIds.delete(id);
      }
    }

    const deleteMatch = pathname.match(/^\/pe\/browser\/sessions\/([^/]+)$/);
    if (req.method === "DELETE" && deleteMatch) {
      const id = decodeURIComponent(deleteMatch[1]!);
      const removed = await closeEntry(id);
      if (!removed) {
        sendJson(res, 404, { code: "SessionNotFound", message: `No relay session '${id}'` });
        return;
      }
      sendJson(res, 200, { closed: true, id });
      return;
    }

    sendJson(res, 404, { code: "NotFound", message: `Unknown browser relay route ${pathname}` });
  }

  return {
    handleHttp(req, res, port) {
      void routeHttp(req, res, port).catch((error) => {
        if (error instanceof BrowserError) {
          const status =
            error.code === "InvalidArgument"
              ? 400
              : error.code === "SessionNotFound"
                ? 404
                : error.code === "ConsentPending" ||
                    error.code === "SessionExists" ||
                    error.code === "ProfileBusy"
                  ? 409
                  : 502;
          sendJson(res, status, { code: error.code, message: error.message, data: error.data });
          return;
        }
        sendJson(res, 500, {
          code: "RelayError",
          message: error instanceof Error ? error.message : String(error),
        });
      });
    },

    handleUpgrade(req, socket, head, port) {
      if (!isAuthorized(req, port)) {
        socket.end("HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n", () => socket.destroy());
        return;
      }
      const url = new URL(req.url ?? "/", `http://127.0.0.1:${port}`);
      const match = url.pathname.match(/^\/pe\/browser\/ws\/([^/]+)$/);
      const id = match ? decodeURIComponent(match[1]!) : undefined;
      const session = id ? entries.get(id) : undefined;
      if (!session || session.conn.upstream.readyState !== 1) {
        socket.end("HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n", () => socket.destroy());
        return;
      }
      wss.handleUpgrade(req, socket, head, (ws) => {
        wireDownstream(session, ws);
      });
    },

    async closeAll() {
      closed = true;
      for (const socket of pendingSockets) socket.terminate();
      const ids = Array.from(entries.keys());
      for (const id of ids) {
        const session = entries.get(id);
        if (!session) continue;
        if (session.info.custody === "owned" && !session.info.persistent) {
          await closeEntry(id);
        } else {
          entries.delete(id);
          session.conn.sessions.delete(session);
          for (const client of session.clients) {
            client.closed = true;
            try {
              client.ws.close(1001);
            } catch {
              client.ws.terminate();
            }
          }
          session.clients.clear();
        }
      }
      for (const conn of upstreams.values()) conn.upstream.close(1000);
      await new Promise<void>((resolveClose) => wss.close(() => resolveClose()));
    },
  };
}
