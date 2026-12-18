#!/usr/bin/env node
/**
 * Challenger A: Hostless / Ephemeral On-Demand Local Runtime (~220 LOC)
 * - CLI / Agent reads & writes workspace files directly on disk (atomic rename + SHA-256 ETag CAS + advisory lockfile).
 * - Revit bridge calls read the SDK session port/token file directly and talk over loopback HTTP/SSE (no permanent Host).
 * - Browser UI starts an ephemeral loopback HTTP+SSE server on demand, watches disk via fs.watch,
 *   pushes live workspace & UI hot-reload updates to Chromium, and exits cleanly when the last tab closes.
 */
import { createHash, randomBytes } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  openSync,
  closeSync,
  readFileSync,
  readdirSync,
  renameSync,
  unlinkSync,
  watch,
  writeFileSync,
} from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { dirname, join, resolve } from "node:path";

const sha256 = (text: string) => createHash("sha256").update(text).digest("hex").slice(0, 16);

export interface WorkspaceDoc {
  path: string;
  etag: string;
  content: string;
}

function acquireLock(lockPath: string, timeoutMs = 2000): () => void {
  const deadline = Date.now() + timeoutMs;
  mkdirSync(dirname(lockPath), { recursive: true });
  while (true) {
    try {
      const fd = openSync(lockPath, "wx", 0o600);
      writeFileSync(fd, JSON.stringify({ pid: process.pid, at: Date.now() }));
      closeSync(fd);
      return () => {
        try {
          unlinkSync(lockPath);
        } catch {}
      };
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
      try {
        const holder = JSON.parse(readFileSync(lockPath, "utf8")) as { pid?: number };
        if (holder.pid) {
          try {
            process.kill(holder.pid, 0);
          } catch {
            unlinkSync(lockPath);
            continue;
          }
        }
      } catch {}
      if (Date.now() >= deadline) throw new Error(`Lock timeout on ${lockPath}`);
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 5);
    }
  }
}

export function readWorkspaceDoc(workspaceDir: string, relPath: string): WorkspaceDoc | null {
  const full = resolve(workspaceDir, relPath);
  if (!full.startsWith(resolve(workspaceDir)) || !existsSync(full)) return null;
  const content = readFileSync(full, "utf8");
  return { path: relPath, etag: sha256(content), content };
}

export function writeWorkspaceDoc(
  workspaceDir: string,
  relPath: string,
  content: string,
  expectedEtag?: string,
): { ok: true; etag: string } | { ok: false; conflict: true; currentEtag: string | null } {
  const full = resolve(workspaceDir, relPath);
  if (!full.startsWith(resolve(workspaceDir))) throw new Error("Path escapes workspace");
  const release = acquireLock(join(workspaceDir, ".pe-workspace.lock"));
  try {
    const current = existsSync(full) ? readFileSync(full, "utf8") : null;
    const currentEtag = current !== null ? sha256(current) : null;
    if (expectedEtag !== undefined && expectedEtag !== currentEtag) {
      return { ok: false, conflict: true, currentEtag };
    }
    mkdirSync(dirname(full), { recursive: true });
    const tmp = `${full}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
    writeFileSync(tmp, content, { flush: true });
    renameSync(tmp, full);
    return { ok: true, etag: sha256(content) };
  } finally {
    release();
  }
}

export async function callRevitBridgeDirect(
  sessionsDir: string,
  endpointPath: string,
  method: "GET" | "POST" = "GET",
  body?: unknown,
): Promise<{ status: number; sessionPid: number; data: unknown }> {
  const files = existsSync(sessionsDir)
    ? readdirSync(sessionsDir).filter((f) => f.endsWith(".json"))
    : [];
  if (!files.length) throw new Error(`No SDK Revit session files in ${sessionsDir}`);
  const ep = JSON.parse(readFileSync(join(sessionsDir, files[0]!), "utf8")) as {
    pid: number;
    port: number;
    token: string;
  };
  const res = await fetch(`http://127.0.0.1:${ep.port}${endpointPath}`, {
    method,
    headers: {
      "X-Pe-Bridge-Token": ep.token,
      ...(body !== undefined ? { "content-type": "application/json" } : {}),
    },
    body: body !== undefined ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(5000),
  });
  return { status: res.status, sessionPid: ep.pid, data: await res.json() };
}

function renderHtml(token: string, themeCss: string): string {
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <title>Pe.Tools Hostless Challenger A</title>
  <style id="live-theme">${themeCss}</style>
</head>
<body>
  <main data-ready="true">
    <h1>Pe.Tools Ephemeral Local UI (Zero Permanent Daemon)</h1>
    <div id="status">connecting</div>
    <div id="revit-status">revit: idle</div>
    <pre id="doc-content"></pre>
    <div id="doc-etag"></div>
    <div id="paint-seq">0</div>
    <div id="theme-version">0</div>
    <button id="save-btn" type="button">Save Edit</button>
  </main>
  <script type="module">
    const TOKEN = ${JSON.stringify(token)};
    let currentEtag = null;
    let seq = 0;
    let themeVer = 0;
    const contentEl = document.getElementById("doc-content");
    const etagEl = document.getElementById("doc-etag");
    const seqEl = document.getElementById("paint-seq");
    const themeVerEl = document.getElementById("theme-version");
    const statusEl = document.getElementById("status");
    const revitEl = document.getElementById("revit-status");

    async function refreshDoc() {
      const res = await fetch("/api/doc?path=settings/ducts.json", { headers: { "x-session-token": TOKEN } });
      if (!res.ok) return;
      const doc = await res.json();
      currentEtag = doc.etag;
      contentEl.textContent = doc.content;
      etagEl.textContent = doc.etag;
      seq += 1;
      seqEl.textContent = String(seq);
      window.__lastPaintTs = performance.now();
    }

    async function refreshRevit() {
      const res = await fetch("/api/revit/status", { headers: { "x-session-token": TOKEN } });
      const body = await res.json();
      revitEl.textContent = body.ok ? "revit: pid=" + body.sessionPid + " active=" + body.data.activeDoc : "revit: offline";
    }

    document.getElementById("save-btn").addEventListener("click", async () => {
      const next = JSON.stringify({ ductVelMaxFpm: 1800, editedBy: "browser", at: Date.now() }, null, 2);
      await fetch("/api/doc?path=settings/ducts.json", {
        method: "PUT",
        headers: { "content-type": "application/json", "x-session-token": TOKEN },
        body: JSON.stringify({ content: next, expectedEtag: currentEtag }),
      });
    });

    const es = new EventSource("/events?token=" + encodeURIComponent(TOKEN));
    es.addEventListener("open", () => { statusEl.textContent = "connected"; });
    es.addEventListener("workspace-changed", () => { void refreshDoc(); });
    es.addEventListener("hmr-css", (ev) => {
      const payload = JSON.parse(ev.data);
      document.getElementById("live-theme").textContent = payload.css;
      themeVer += 1;
      themeVerEl.textContent = String(themeVer);
      window.__lastHmrPaintTs = performance.now();
    });

    await refreshDoc();
    await refreshRevit();
  </script>
</body>
</html>`;
}

export async function startEphemeralServer(opts: {
  workspaceDir: string;
  sessionsDir?: string;
  themeCssPath?: string;
  idleExitMs?: number;
}) {
  const token = randomBytes(16).toString("hex");
  const clients = new Set<ServerResponse>();
  let hadClient = false;
  let idleTimer: ReturnType<typeof setTimeout> | null = null;
  let lastBroadcastHash = "";
  const idleExitMs = opts.idleExitMs ?? 300;

  const broadcast = (event: string, data: unknown) => {
    const frame = `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
    for (const res of clients) res.write(frame);
  };

  const readTheme = () =>
    opts.themeCssPath && existsSync(opts.themeCssPath)
      ? readFileSync(opts.themeCssPath, "utf8")
      : "body { font-family: system-ui; }";

  const readBody = async (req: IncomingMessage) => {
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    return Buffer.concat(chunks).toString("utf8");
  };

  const server = createServer(async (req, res) => {
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    if (url.pathname === "/") {
      res.writeHead(200, {
        "content-type": "text/html; charset=utf-8",
        "cache-control": "no-store",
      });
      res.end(renderHtml(token, readTheme()));
      return;
    }
    const presented = req.headers["x-session-token"] ?? url.searchParams.get("token");
    if (presented !== token) {
      res.writeHead(403, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: "Invalid ephemeral session token" }));
      return;
    }
    if (url.pathname === "/health") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: true, clients: clients.size }));
      return;
    }
    if (url.pathname === "/events") {
      res.writeHead(200, {
        "content-type": "text/event-stream",
        "cache-control": "no-cache",
        connection: "keep-alive",
      });
      res.write(`event: hello\ndata: ${JSON.stringify({ clients: clients.size + 1 })}\n\n`);
      clients.add(res);
      hadClient = true;
      if (idleTimer) {
        clearTimeout(idleTimer);
        idleTimer = null;
      }
      req.on("close", () => {
        clients.delete(res);
        if (hadClient && clients.size === 0 && idleExitMs > 0) {
          idleTimer = setTimeout(() => void close(), idleExitMs);
        }
      });
      return;
    }
    if (url.pathname === "/api/doc") {
      const rel = url.searchParams.get("path") ?? "settings/ducts.json";
      if (req.method === "GET") {
        const doc = readWorkspaceDoc(opts.workspaceDir, rel);
        res.writeHead(doc ? 200 : 404, { "content-type": "application/json" });
        res.end(JSON.stringify(doc ?? { error: "Not found" }));
        return;
      }
      if (req.method === "PUT") {
        const body = JSON.parse(await readBody(req)) as { content: string; expectedEtag?: string };
        const result = writeWorkspaceDoc(opts.workspaceDir, rel, body.content, body.expectedEtag);
        res.writeHead(result.ok ? 200 : 409, { "content-type": "application/json" });
        res.end(JSON.stringify(result));
        return;
      }
    }
    if (url.pathname === "/api/revit/status") {
      if (!opts.sessionsDir) {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ ok: false }));
        return;
      }
      try {
        const reply = await callRevitBridgeDirect(opts.sessionsDir, "/status", "GET");
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ ok: true, ...reply }));
      } catch (err) {
        res.writeHead(502, { "content-type": "application/json" });
        res.end(JSON.stringify({ ok: false, error: String(err) }));
      }
      return;
    }
    res.writeHead(404).end();
  });

  mkdirSync(opts.workspaceDir, { recursive: true });
  const wsWatcher = watch(opts.workspaceDir, { recursive: true }, (_ev, filename) => {
    if (!filename || filename.endsWith(".tmp") || filename.endsWith(".lock")) return;
    const doc = readWorkspaceDoc(opts.workspaceDir, "settings/ducts.json");
    if (!doc || doc.etag === lastBroadcastHash) return;
    lastBroadcastHash = doc.etag;
    broadcast("workspace-changed", { file: filename, etag: doc.etag, ts: Date.now() });
  });

  const cssWatcher =
    opts.themeCssPath && existsSync(dirname(opts.themeCssPath))
      ? watch(dirname(opts.themeCssPath), (_ev, filename) => {
          if (filename && opts.themeCssPath!.endsWith(filename) && existsSync(opts.themeCssPath!)) {
            broadcast("hmr-css", { css: readTheme(), ts: Date.now() });
          }
        })
      : null;

  let closed = false;
  const close = async () => {
    if (closed) return;
    closed = true;
    if (idleTimer) clearTimeout(idleTimer);
    wsWatcher.close();
    cssWatcher?.close();
    for (const c of clients) c.end();
    clients.clear();
    server.closeAllConnections();
    await new Promise<void>((r) => server.close(() => r()));
  };

  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const addr = server.address();
  const port = typeof addr === "object" && addr ? addr.port : 0;
  return { port, token, origin: `http://127.0.0.1:${port}`, close };
}

// CLI entrypoint when executed directly
if (process.argv[1] && resolve(process.argv[1]) === resolve(import.meta.filename)) {
  const [cmd, ...rest] = process.argv.slice(2);
  const arg = (flag: string) => {
    const i = rest.indexOf(flag);
    return i >= 0 ? rest[i + 1] : undefined;
  };
  if (cmd === "read") {
    const doc = readWorkspaceDoc(arg("--workspace")!, arg("--path") ?? "settings/ducts.json");
    console.log(JSON.stringify(doc));
  } else if (cmd === "write") {
    const res = writeWorkspaceDoc(
      arg("--workspace")!,
      arg("--path") ?? "settings/ducts.json",
      arg("--content")!,
      arg("--etag"),
    );
    console.log(JSON.stringify(res));
    if (!res.ok) process.exitCode = 2;
  } else if (cmd === "revit-status") {
    const res = await callRevitBridgeDirect(arg("--sessions")!, "/status", "GET");
    console.log(JSON.stringify(res));
  } else if (cmd === "serve") {
    const srv = await startEphemeralServer({
      workspaceDir: arg("--workspace")!,
      sessionsDir: arg("--sessions"),
      themeCssPath: arg("--theme"),
      idleExitMs: Number(arg("--idle-exit-ms") ?? "300"),
    });
    console.log(
      `READY ${JSON.stringify({ pid: process.pid, port: srv.port, origin: srv.origin, token: srv.token })}`,
    );
    for (const sig of ["SIGINT", "SIGTERM"] as const) process.once(sig, () => void srv.close());
  }
}
