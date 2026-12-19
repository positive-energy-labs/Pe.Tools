/**
 * The J10 host doors as tests drive them: a loopback desktop host (`bootSpaceHost`) over its own
 * state root, a local human caller, `/call` and `/pe/*` with status checks, the Timeline read, the
 * spool's import, and the committed sync rows read straight from `pe.db`.
 */
import type { DocumentKey } from "@pe/host-contracts/agent";
import { readdirSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { expect } from "vite-plus/test";
import { mintContext } from "../src/page-identity.ts";
import { FENCE } from "./j10-world.ts";
import { bootSpaceHost, type RosterState } from "./space-host.ts";

export type Host = Awaited<ReturnType<typeof bootSpaceHost>>;
export const human = mintContext({ kind: "human", via: "local" });
export const at = (minute: number) => `2026-12-17T11:${String(minute).padStart(2, "0")}:00.000Z`;
export const spoolOf = (stateDir: string) => join(stateDir, "cache", "sync-spool");

export const boot = (
  stateRoot: string,
  doc: DocumentKey,
  sessions: boolean,
  reply: () => unknown = () => null,
  /** What the roster reports (`bootSpaceHost`): revision 9 and no links when absent. */
  roster?: () => RosterState,
  fence: typeof FENCE = FENCE,
) =>
  bootSpaceHost({
    stateRoot,
    doc,
    fence,
    sessions,
    reply: (key) => (key.startsWith("revit.detail.space-") ? reply() : null),
    ...(roster ? { roster } : {}),
  });
export const ok = async (host: Host, path: string, body: unknown, status = 200) => {
  const res = await host.http(path, body, human);
  expect(res.status, res.text).toBe(status);
  return res.json;
};
export const call = (host: Host, key: string, request: unknown, status = 200, extra = {}) =>
  host
    .http("/call", { key, request }, human, undefined, extra)
    .then((res) => (expect(res.status, res.text).toBe(status), res.json));
export const timeline = async (host: Host, document: DocumentKey) =>
  (await ok(host, "/pe/reads/value", { read: "shell.timeline", args: { document } })).value
    .events as Array<Record<string, any>>;
/** The boot scan runs beside startup; it is done when only set-aside files remain. */
export const imported = async (stateDir: string) => {
  const deadline = Date.now() + 10_000;
  while (readdirSync(spoolOf(stateDir)).some((f) => f !== "rejected")) {
    if (Date.now() > deadline)
      throw new Error(`Spool not imported: ${readdirSync(spoolOf(stateDir)).join(", ")}`);
    await new Promise((r) => setTimeout(r, 50));
  }
};
export const syncRows = (dbPath: string) => {
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    return (
      db.prepare("SELECT key, value FROM kv WHERE ns = 'sync_occ'").all() as Array<{
        key: string;
        value: string;
      }>
    ).map((r) => ({ id: r.key, ...JSON.parse(r.value) }));
  } finally {
    db.close();
  }
};
