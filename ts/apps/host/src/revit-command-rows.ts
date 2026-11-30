import {
  capabilityPrincipals,
  defaultCapabilityIcon,
  doCapabilityKindOf,
  revitCommandKey,
  sameOpenFence,
  type Capability,
  type CapabilitySourceStatus,
  type DocumentActTarget,
} from "@pe/agent-contracts";
import type { HostOps } from "@pe/host-contracts/generated";
import { createHash } from "node:crypto";

type List = HostOps["revit.read.commands.list"];
export type RevitCommandTarget = DocumentActTarget & { readonly session: string };
/** The caller binds private command provenance and invokes on this exact attached document. */
type NativeCall<K extends keyof HostOps> = (
  operation: K,
  input: HostOps[K]["request"],
  target: RevitCommandTarget,
) => Promise<HostOps[K]["response"]>;
type Catalog =
  | { kind: "ready"; rows: readonly Capability[]; status: CapabilitySourceStatus }
  | { kind: "unavailable"; rows: readonly []; status: CapabilitySourceStatus };
type Entry = {
  target: RevitCommandTarget;
  expires: number;
  catalog: Promise<Catalog>;
  icons: Map<string, Buffer>;
  value?: Catalog;
  /** The previous answer, served while this refresh is in flight. */
  stale?: Promise<Catalog>;
};

const REFRESH_MS = 5_000;
const MAX_SESSIONS = 8;
const MAX_PNG_BYTES = 8_192;
const PNG_HEADER = Buffer.from("89504e470d0a1a0a0000000d49484452", "hex");
const unavailable = (reason: string): Catalog => ({
  kind: "unavailable",
  rows: [],
  status: { state: "unknown", reason },
});
const pending = Promise.resolve(unavailable("Reading Revit commands."));
const targetChanged = () =>
  unavailable("The active Revit target changed while reading ribbon commands.");

/** Own one cache per host. Invalidate on disconnect, reconnect, or active-window change. */
export function createRevitCommandCache(changed: (session: string) => void = () => {}) {
  const idle = new Map<string, Entry>();
  const flights = new Map<string, Entry>();
  return {
    idle,
    flights,
    changed,
    invalidate: (session: string) => {
      idle.delete(session);
      flights.delete(session);
    },
  };
}
type CommandCache = ReturnType<typeof createRevitCommandCache>;

export function loadRevitCommandRows(
  cache: CommandCache,
  target: RevitCommandTarget | null,
  read: NativeCall<"revit.read.commands.list">,
  revalidate = false,
  waitForFirst = true,
): Promise<Catalog> {
  if (!target) return Promise.resolve(unavailable("No active Revit document is available."));
  const { session, key, fence } = target;
  const previous = cache.flights.get(session) ?? cache.idle.get(session);
  const sameTarget = previous?.target.key === key && sameOpenFence(previous.target.fence, fence);
  if (!revalidate && sameTarget && previous.expires > Date.now())
    return previous.value
      ? previous.catalog
      : (previous.stale ?? (waitForFirst ? previous.catalog : pending));
  // A list read costs Revit about a second, so the last good answer for this same opening is served, however long ago
  // it expired, while one refresh runs (P057; owner: show optimistic, then update). Its availability is as old as that
  // answer until the refresh lands. An opening change, disconnect or invalidate drops it; `revalidate` still waits.
  const served = !revalidate && sameTarget && previous.value ? previous.catalog : undefined;

  const entry: Entry = {
    target,
    expires: Infinity,
    icons: sameTarget ? previous.icons : new Map(),
    ...(served ? { stale: served } : {}),
    catalog: Promise.resolve().then(async () => {
      const displaced = () => cache.flights.get(session) !== entry;
      if (displaced()) return targetChanged();

      const icons = new Map<string, Buffer>();
      let catalog: Catalog;
      try {
        const data = await read("revit.read.commands.list", {}, target);
        if (displaced()) return targetChanged();
        catalog = projectRows(data, session, icons);
      } catch (error) {
        if (displaced()) return targetChanged();
        icons.clear();
        catalog = unavailable(
          error instanceof Error && error.message
            ? error.message
            : "Revit ribbon commands are unavailable.",
        );
      }

      entry.icons = icons;
      entry.value = catalog;
      entry.expires = Date.now() + REFRESH_MS;
      delete entry.stale;
      cache.flights.delete(session);
      cache.idle.set(session, entry);
      if (cache.idle.size > MAX_SESSIONS) cache.idle.delete(cache.idle.keys().next().value!);
      if (
        !sameTarget ||
        !previous.value ||
        JSON.stringify(previous.value) !== JSON.stringify(catalog)
      )
        cache.changed(session);
      return catalog;
    }),
  };
  cache.idle.delete(session);
  cache.flights.set(session, entry);
  return served ?? (waitForFirst ? entry.catalog : pending);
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
    status: {
      state: "ready",
      ...(data.page.isTruncated
        ? {
            reason: `Showing ${rows.size} of ${data.page.totalCount} ribbon commands.`,
          }
        : {}),
    },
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
  for (const entries of [cache.flights, cache.idle]) {
    for (const entry of entries.values()) {
      const png = entry.icons.get(hash);
      if (png) return png;
    }
  }
  return null;
}
