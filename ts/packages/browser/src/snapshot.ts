import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import type { Protocol } from "devtools-protocol";
import type { CdpClient } from "./cdp.ts";
import { BrowserError } from "./errors.ts";

export interface SnapshotRef {
  ref: string;
  role: string;
  name: string;
  value?: string;
  disabled?: boolean;
  checked?: boolean | "mixed";
  backendDOMNodeId: number;
}

export interface SnapshotResult {
  url: string;
  title: string;
  /** Compact accessibility outline with @e1, @e2... refs for interactive controls. */
  tree: string;
  refs: Record<string, SnapshotRef>;
}

export interface SnapshotOptions {
  /** Include non-interactive landmarks/headings for page context (default true). */
  includeContext?: boolean;
  /** Maximum lines to emit (default 400). */
  maxLines?: number;
  /** Optional path to persist the ref -> backendDOMNodeId map for CLI follow-up commands. */
  storePath?: string;
}

export interface StoredSnapshotRefs {
  url: string;
  loaderId?: string;
  refs: Record<string, SnapshotRef>;
}

const INTERACTIVE_ROLES = new Set([
  "button",
  "link",
  "textbox",
  "searchbox",
  "combobox",
  "listbox",
  "option",
  "checkbox",
  "radio",
  "switch",
  "tab",
  "menuitem",
  "menuitemcheckbox",
  "menuitemradio",
  "slider",
  "spinbutton",
  "treeitem",
  "row",
]);

const CONTEXT_ROLES = new Set([
  "heading",
  "navigation",
  "main",
  "dialog",
  "alertdialog",
  "alert",
  "status",
  "region",
  "form",
  "table",
  "toolbar",
  "tablist",
  "menu",
  "list",
]);

interface LoadedRefTable {
  url: string;
  loaderId?: string;
  byRef: Map<string, number>;
}

const inMemoryRefs = new WeakMap<object, LoadedRefTable>();

export function setPageRefs(page: object, stored: StoredSnapshotRefs): void {
  const byRef = new Map<string, number>();
  for (const entry of Object.values(stored.refs)) byRef.set(entry.ref, entry.backendDOMNodeId);
  inMemoryRefs.set(page, { url: stored.url, loaderId: stored.loaderId, byRef });
}

function normalizeRef(ref: string): string {
  const trimmed = ref.trim();
  return trimmed.startsWith("@") ? trimmed : `@${trimmed}`;
}

export function isSnapshotRef(value: string): boolean {
  return /^@e\d+$/.test(value.trim());
}

export async function loadPersistedRefs(storePath: string): Promise<StoredSnapshotRefs | null> {
  try {
    const raw = await readFile(storePath, "utf8");
    const parsed = JSON.parse(raw) as unknown;
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return null;
    const record = parsed as Record<string, unknown>;
    if (
      typeof record.url === "string" &&
      typeof record.refs === "object" &&
      record.refs !== null &&
      !Array.isArray(record.refs)
    ) {
      return {
        url: record.url,
        ...(typeof record.loaderId === "string" ? { loaderId: record.loaderId } : {}),
        refs: record.refs as Record<string, SnapshotRef>,
      };
    }
    return null;
  } catch {
    return null;
  }
}

export function refStorePath(homeDir: string, sessionId: string, targetId: string): string {
  const safeTarget = targetId.replace(/[^A-Za-z0-9._-]/g, "_");
  return join(homeDir, sessionId, `refs-${safeTarget}.json`);
}

function axString(value?: Protocol.Accessibility.AXValue): string {
  if (!value || value.value === undefined || value.value === null) return "";
  return String(value.value).replace(/\s+/g, " ").trim();
}

function axProp(
  node: Protocol.Accessibility.AXNode,
  name: string,
): Protocol.Accessibility.AXValue | undefined {
  return node.properties?.find((p) => p.name === name)?.value;
}

async function currentDocumentProvenance(
  page: Pick<CdpClient, "send">,
): Promise<{ url?: string; loaderId?: string }> {
  try {
    const { frameTree } = await page.send("Page.getFrameTree");
    return { url: frameTree.frame.url, loaderId: frameTree.frame.loaderId };
  } catch {
    return {};
  }
}

/**
 * Capture a compact, token-efficient accessibility outline with deterministic `@e1` refs
 * backed by CDP `backendDOMNodeId`s and bound to the current document's loaderId/URL.
 */
export async function snapshotPage(
  page: Pick<CdpClient, "send" | "evaluate">,
  options: SnapshotOptions = {},
): Promise<SnapshotResult> {
  const includeContext = options.includeContext ?? true;
  const maxLines = options.maxLines ?? 400;
  const [meta, ax, doc] = await Promise.all([
    page.evaluate(() => ({ url: location.href, title: document.title })),
    page.send("Accessibility.getFullAXTree", {}),
    currentDocumentProvenance(page),
  ]);

  const nodes = ax.nodes;
  const byId = new Map<string, Protocol.Accessibility.AXNode>();
  for (const node of nodes) byId.set(node.nodeId, node);

  const lines: string[] = [];
  const refs: Record<string, SnapshotRef> = {};
  let nextRef = 0;
  const visited = new Set<string>();

  const walk = (nodeId: string, depth: number) => {
    if (visited.has(nodeId) || lines.length >= maxLines) return;
    visited.add(nodeId);
    const node = byId.get(nodeId);
    if (!node) return;
    const role = axString(node.role).toLowerCase();
    const name = axString(node.name);
    const value = axString(node.value);
    const interactive =
      !node.ignored && INTERACTIVE_ROLES.has(role) && node.backendDOMNodeId !== undefined;
    const contextual = !node.ignored && includeContext && CONTEXT_ROLES.has(role) && Boolean(name);

    let nextDepth = depth;
    if (interactive && node.backendDOMNodeId !== undefined) {
      const ref = `@e${++nextRef}`;
      const disabled = axProp(node, "disabled")?.value === true;
      const checkedRaw = axProp(node, "checked")?.value;
      const checked =
        checkedRaw === true || checkedRaw === "true"
          ? true
          : checkedRaw === "mixed"
            ? "mixed"
            : checkedRaw === false || checkedRaw === "false"
              ? false
              : undefined;
      refs[ref] = {
        ref,
        role,
        name,
        ...(value ? { value } : {}),
        ...(disabled ? { disabled: true } : {}),
        ...(checked !== undefined ? { checked } : {}),
        backendDOMNodeId: node.backendDOMNodeId,
      };
      const parts = [`${"  ".repeat(depth)}${ref} ${role}`];
      if (name) parts.push(JSON.stringify(name));
      if (value && value !== name) parts.push(`value=${JSON.stringify(value)}`);
      if (disabled) parts.push("[disabled]");
      if (checked === true) parts.push("[checked]");
      if (checked === "mixed") parts.push("[mixed]");
      lines.push(parts.join(" "));
      nextDepth = depth + 1;
    } else if (contextual) {
      lines.push(`${"  ".repeat(depth)}${role} ${JSON.stringify(name)}`);
      nextDepth = depth + 1;
    }

    for (const childId of node.childIds ?? []) walk(childId, nextDepth);
  };

  if (nodes[0]) walk(nodes[0].nodeId, 0);
  const stored: StoredSnapshotRefs = {
    url: meta.url,
    ...(doc.loaderId ? { loaderId: doc.loaderId } : {}),
    refs,
  };
  setPageRefs(page, stored);
  if (options.storePath) {
    await mkdir(dirname(options.storePath), { recursive: true });
    await writeFile(options.storePath, JSON.stringify(stored, null, 2), "utf8");
  }

  return {
    url: meta.url,
    title: meta.title,
    tree: lines.join("\n"),
    refs,
  };
}

/** Resolve a `@eN` ref on `page` to a RemoteObjectId via CDP `DOM.resolveNode`, verifying document freshness. */
export async function resolveRefObjectId(
  page: Pick<CdpClient, "send">,
  ref: string,
): Promise<string> {
  const normalized = normalizeRef(ref);
  const table = inMemoryRefs.get(page);
  const backendNodeId = table?.byRef.get(normalized);
  if (!table || backendNodeId === undefined) {
    throw new BrowserError(
      "RefNotFound",
      `Snapshot ref ${normalized} is not loaded on this page; run snapshot first.`,
      { outcome: "not-sent", data: { ref: normalized } },
    );
  }
  const current = await currentDocumentProvenance(page);
  const navigated =
    (table.loaderId && current.loaderId && table.loaderId !== current.loaderId) ||
    (!table.loaderId && current.url && table.url !== current.url);
  if (navigated) {
    inMemoryRefs.delete(page);
    throw new BrowserError(
      "StaleRef",
      `Snapshot ref ${normalized} is stale because the page navigated; run snapshot again.`,
      {
        outcome: "not-sent",
        data: { ref: normalized, snapshotUrl: table.url, currentUrl: current.url },
      },
    );
  }
  let resolved: Protocol.DOM.ResolveNodeResponse;
  try {
    resolved = await page.send("DOM.resolveNode", { backendNodeId });
  } catch (cause) {
    throw new BrowserError(
      "RefNotFound",
      `Snapshot ref ${normalized} no longer resolves to a live DOM element; run snapshot again.`,
      { outcome: "not-sent", cause, data: { ref: normalized, backendNodeId } },
    );
  }
  if (!resolved.object.objectId) {
    throw new BrowserError(
      "RefNotFound",
      `Snapshot ref ${normalized} no longer resolves to a live DOM element; run snapshot again.`,
      { outcome: "not-sent", data: { ref: normalized, backendNodeId } },
    );
  }
  return resolved.object.objectId;
}
