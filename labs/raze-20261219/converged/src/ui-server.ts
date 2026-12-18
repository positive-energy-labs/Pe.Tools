// Ephemeral local UI server (Track 2, Challenger A), one per project file:
//   - elected by a lockfile beside the project (`<proj>.ui.json`); a second launch joins the first and exits;
//   - listens on 127.0.0.1:0 with a per-launch token;
//   - pushes the project's state over SSE whenever the file changes on disk (any writer: CLI, agent, another tab);
//   - exits 0 and removes its lockfile shortly after the last tab disconnects. Nothing stays resident.
import { createServer, type ServerResponse } from "node:http";
import { closeSync, openSync, readFileSync, unlinkSync, watch, writeFileSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { basename, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { Project } from "./store.ts";
import { compareLines, evaluateLine } from "./evaluate.ts";
import { capabilities } from "./capabilities.ts";
import { hashOf } from "./canonical.ts";

const GRACE_MS = 300;
const FIRST_CLIENT_TIMEOUT_MS = 60_000;
const page = readFileSync(fileURLToPath(new URL("../ui/index.html", import.meta.url)), "utf8");

const alive = (pid: number) => { try { process.kill(pid, 0); return true; } catch { return false; } };

export async function serve(proj: string) {
  const t0 = performance.now();
  const lockPath = `${proj}.ui.json`;
  // Election: exactly one server per project file.
  for (let attempt = 0; ; attempt++) {
    try {
      closeSync(openSync(lockPath, "wx", 0o600));
      break;
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
      const holder = (() => { try { return JSON.parse(readFileSync(lockPath, "utf8")) as { pid: number; url: string }; } catch { return null; } })();
      if (holder && alive(holder.pid)) {
        process.stdout.write(JSON.stringify({ elected: false, joined: holder.url, pid: holder.pid }) + "\n");
        return;
      }
      // An empty lock is a server still starting; give it 2 s before treating the lock as stale.
      if (!holder && attempt < 100) { await new Promise((r) => setTimeout(r, 20)); continue; }
      try { unlinkSync(lockPath); } catch {}
    }
  }

  const token = randomBytes(16).toString("hex");
  const db = Project.open(proj, { readOnly: true });
  const stateOf = () => {
    const lines = db.lines().sort((a, b) => (a.name === "main" ? -1 : b.name === "main" ? 1 : a.name.localeCompare(b.name)));
    const views = lines.map((l) => evaluateLine(db, l.name));
    const fork = lines.find((l) => l.name !== "main")?.name;
    const comparison = fork ? compareLines(db, "main", fork) : null;
    const state = { project: { id: db.id, name: db.name, file: basename(proj) }, lines: views, comparison, capabilities: capabilities() };
    return { ...state, stateHash: hashOf(state) };
  };
  let state = stateOf();
  const clients = new Set<ServerResponse>();
  let everConnected = false;
  let exitTimer: NodeJS.Timeout | undefined;

  const push = () => {
    const next = stateOf();
    if (next.stateHash === state.stateHash) return;
    state = next;
    const frame = `event: state\ndata: ${JSON.stringify(state)}\n\n`;
    for (const c of clients) c.write(frame);
  };
  // Any writer folds its commit into the main file; watch the folder so renames and the -wal both count.
  const watcher = watch(dirname(proj), (_e, f) => { if (f && f.startsWith(basename(proj)) && !f.endsWith(".ui.json")) push(); });

  const authed = (u: URL, h: Record<string, unknown>) => u.searchParams.get("t") === token || h["x-pe-ui-token"] === token;
  const server = createServer((req, res) => {
    const u = new URL(req.url ?? "/", "http://x");
    if (u.pathname === "/health") return res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ ok: true, pid: process.pid }));
    if (!authed(u, req.headers)) return res.writeHead(403).end("token required");
    if (u.pathname === "/") return res.writeHead(200, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" }).end(page);
    if (u.pathname === "/api/state") return res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(state));
    if (u.pathname === "/api/line") {
      try { return res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(evaluateLine(db, u.searchParams.get("name") ?? "main"))); }
      catch (e) { return res.writeHead(404, { "content-type": "application/json" }).end(JSON.stringify({ error: String(e) })); }
    }
    if (u.pathname === "/events") {
      res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-store", connection: "keep-alive" });
      res.write(`event: state\ndata: ${JSON.stringify(state)}\n\n`);
      clients.add(res);
      everConnected = true;
      clearTimeout(exitTimer);
      req.on("close", () => {
        clients.delete(res);
        if (clients.size === 0) exitTimer = setTimeout(shutdown, GRACE_MS);
      });
      return;
    }
    res.writeHead(404).end();
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const port = (server.address() as { port: number }).port;
  const url = `http://127.0.0.1:${port}/?t=${token}`;
  writeFileSync(lockPath, JSON.stringify({ pid: process.pid, port, url }));

  let done = false;
  function shutdown() {
    if (done || clients.size > 0) return;
    done = true;
    watcher.close();
    server.close(() => {
      db.close();
      try { unlinkSync(lockPath); } catch {}
      process.stdout.write(JSON.stringify({ exited: "last tab closed", afterMs: Math.round(performance.now() - t0) }) + "\n");
      process.exit(0);
    });
    server.closeAllConnections();
  }
  setTimeout(() => { if (!everConnected) shutdown(); }, FIRST_CLIENT_TIMEOUT_MS).unref();
  process.on("SIGTERM", () => { for (const c of clients) c.end(); clients.clear(); shutdown(); });
  process.stdout.write(JSON.stringify({ elected: true, url, port, pid: process.pid, bootMs: +(performance.now() - t0).toFixed(1) }) + "\n");
}
