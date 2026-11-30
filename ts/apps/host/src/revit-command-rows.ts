import {
  capabilityPrincipals,
  defaultCapabilityIcon,
  doCapabilityKindOf,
  revitCommandKey,
  sameOpenFence,
  type Capability,
  type CapabilityActOutcome,
  type DocumentActTarget,
} from "@pe/agent-contracts";
import type { HostOps } from "@pe/host-contracts/generated";
import { BridgeError } from "@pe/host-internal/bridge";
import { createHash } from "node:crypto";

type List = HostOps["revit.read.commands.list"];
type Post = HostOps["revit.apply.command.execute"];
export type RevitCommandTarget = DocumentActTarget & { readonly session: string };
/** The caller binds private command provenance and invokes on this exact attached document. */
type NativeCall<K extends keyof HostOps> = (
  operation: K,
  input: HostOps[K]["request"],
  target: RevitCommandTarget,
) => Promise<HostOps[K]["response"]>;
type Catalog =
  | { kind: "ready"; rows: readonly Capability[]; status: string }
  | { kind: "unavailable"; rows: readonly []; status: string };
type Entry = {
  target: RevitCommandTarget;
  expires: number;
  catalog: Promise<Catalog>;
  icons: Map<string, Buffer>;
};

const REFRESH_MS = 5_000;
const MAX_SESSIONS = 8;
const MAX_PNG_BYTES = 8_192;
const PNG_HEADER = Buffer.from("89504e470d0a1a0a0000000d49484452", "hex");
const unavailable = (status: string): Catalog => ({ kind: "unavailable", rows: [], status });

/** Own one cache per host. Invalidate on disconnect, reconnect, or active-window change. */
export function createRevitCommandCache() {
  const entries = new Map<string, Entry>();
  return { entries, invalidate: (session: string) => entries.delete(session) };
}
type CommandCache = ReturnType<typeof createRevitCommandCache>;

export function loadRevitCommandRows(
  cache: CommandCache,
  target: RevitCommandTarget | null,
  read: NativeCall<"revit.read.commands.list">,
): Promise<Catalog> {
  if (!target) return Promise.resolve(unavailable("No active Revit document is available."));
  const { session, key, fence } = target;
  const previous = cache.entries.get(session);
  const sameTarget = previous?.target.key === key && sameOpenFence(previous.target.fence, fence);
  if (sameTarget && previous.expires > Date.now()) return previous.catalog;

  const entry: Entry = {
    target,
    expires: Infinity,
    icons: sameTarget ? previous.icons : new Map(),
    catalog: Promise.resolve().then(async () => {
      const displaced = () => cache.entries.get(session) !== entry;
      const stale = () =>
        unavailable("The active Revit target changed while reading ribbon commands.");
      try {
        if (displaced()) return stale();
        const data = await read("revit.read.commands.list", {}, target);
        if (displaced()) return stale();
        const icons = new Map<string, Buffer>();
        const catalog = projectRows(data, session, icons);
        entry.icons = icons;
        return catalog;
      } catch (error) {
        entry.icons = new Map();
        return unavailable(
          error instanceof Error && error.message
            ? error.message
            : "Revit ribbon commands are unavailable.",
        );
      } finally {
        entry.expires = Date.now() + REFRESH_MS;
      }
    }),
  };
  cache.entries.delete(session);
  cache.entries.set(session, entry);
  for (const oldest of cache.entries.keys()) {
    if (cache.entries.size <= MAX_SESSIONS) break;
    cache.entries.delete(oldest);
  }
  return entry.catalog;
}

function projectRows(data: List["response"], session: string, icons: Entry["icons"]): Catalog {
  const rows = new Map<string, Capability>();
  for (const row of data.rows) {
    const key = revitCommandKey(row.id);
    if (rows.has(key) || doCapabilityKindOf(key) !== "revit") continue;
    const png = decodeIcon(row.iconPngBase64);
    let icon = defaultCapabilityIcon("revit");
    if (png) {
      const hash = createHash("sha256")
        .update(JSON.stringify([session, row.id]))
        .update(png)
        .digest("hex");
      icons.set(hash, png);
      icon = { image: `/pe/revit-command-icons/${hash}.png` };
    }
    rows.set(key, {
      key,
      kind: "revit",
      title: row.title,
      description: row.path || "Post this command in Revit.",
      finds: [row.path, row.shortcut].filter((value): value is string => !!value),
      availability: row.canPost
        ? { state: "available" }
        : {
            state: "unavailable",
            reason: "This command is unavailable in the active Revit window.",
          },
      icon,
      needs: "document",
      effect: "command",
      mutates: true,
      principal: capabilityPrincipals(true),
      input: { type: "object", additionalProperties: false },
      source: "revit.read.commands.list",
      rank: 0,
    });
  }
  return {
    kind: "ready",
    rows: [...rows.values()],
    status: data.page.isTruncated
      ? `Showing ${rows.size} of ${data.page.totalCount} ribbon commands.`
      : "ready",
  };
}

function decodeIcon(base64: string | null | undefined): Buffer | null {
  if (!base64 || base64.length > Math.ceil(MAX_PNG_BYTES / 3) * 4) return null;
  const png = Buffer.from(base64, "base64");
  if (png.length < 33 || png.length > MAX_PNG_BYTES || !png.subarray(0, 16).equals(PNG_HEADER))
    return null;
  const width = png.readUInt32BE(16);
  const height = png.readUInt32BE(20);
  return width > 0 && width <= 32 && height > 0 && height <= 32 ? png : null;
}

/** The route serves these bytes as image/png under /pe/revit-command-icons/:hash.png. */
export function getRevitCommandIconPng(cache: CommandCache, hash: string): Buffer | null {
  for (const entry of cache.entries.values()) {
    const png = entry.icons.get(hash);
    if (png) return png;
  }
  return null;
}

type PostOutcome = Extract<CapabilityActOutcome, { kind: "posted" | "refused" }>;
const refuse = (code: string, reason: string): PostOutcome => ({
  kind: "refused",
  refused: true,
  code,
  reason,
});

/** The supplied post port must use the caller's existing write admission and exact document act. */
export async function postRevitCommand(
  target: RevitCommandTarget,
  key: string,
  post: NativeCall<"revit.apply.command.execute">,
): Promise<PostOutcome> {
  if (doCapabilityKindOf(key) !== "revit")
    return refuse("revit.command.invalid", "Expected an exact Revit command key.");

  const commandId = key.slice("revit:".length);
  let receipt: Post["response"];
  try {
    receipt = await post("revit.apply.command.execute", { commandId }, target);
  } catch (error) {
    if (!(error instanceof BridgeError) || error.statusCode !== 409) throw error;
    const unavailableCommand = error.evidence.issues?.find(
      (issue) => issue.instancePath === "$.commandId" && issue.code === "RibbonCommandUnavailable",
    );
    if (unavailableCommand) return refuse("revit.command.unavailable", unavailableCommand.message);
    if (
      error.evidence.notDispatched ||
      [
        "DocumentNotActive",
        "DocumentHeadless",
        "stale-fence",
        "not-found",
        "document-closed",
        "ambiguous",
        "linked-read-only",
      ].some((code) => code === error.nativeCode)
    )
      return refuse("revit.command.refused", error.message);
    throw error;
  }
  if (receipt.commandId !== commandId)
    throw new Error("Revit acknowledged a different ribbon command.");
  return { kind: "posted", commandId };
}
