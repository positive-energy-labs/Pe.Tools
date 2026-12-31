import { randomBytes } from "node:crypto";
import { mkdirSync, readdirSync, readFileSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Caller } from "@pe/host-contracts/agent";
import { productScratchPath } from "@pe/host-contracts/node/service-identity";
import { runtimeRoot } from "@pe/runtime/runtime-owner";

const RESULT_CAP_CHARS = 20_000;
const CHUNK_RESPONSE_BUDGET = RESULT_CAP_CHARS - 500;
const DEFAULT_READ_LIMIT = 12_000;
const MAX_READ_LIMIT = 16_000;
const HEAD_CHARS = 1_500;
const KEYS_CHARS = 700;
const KEEP_MS = 3 * 24 * 3_600_000;
const MAX_REGISTRY_ENTRIES = 500;
const VALID_SPILL_ID = /^[A-Za-z0-9._-]+$/;

type SpillEntry = {
  readonly path: string;
  readonly owner: string | undefined;
  readonly createdAt: number;
};

const spillRegistry = new Map<string, SpillEntry>();

const defaultSpillDir = () => join(productScratchPath(runtimeRoot()), "tool-output");

export function spillOwner(caller: Caller | undefined): string {
  if (!caller) return "local";
  if (caller.kind === "pea") return `pea:${caller.thread ?? caller.context}`;
  if (caller.kind === "external-mcp")
    return caller.device ? `device:${caller.device}` : `ext:${caller.context}`;
  if (caller.kind === "human")
    return caller.device ? `device:${caller.device}` : `human:${caller.via}`;
  return `other:${caller.kind}`;
}

export function capResultText(
  toolId: string,
  result: unknown,
  text: string,
  dirOrOptions?: string | { readonly dir?: string; readonly owner?: string },
): string {
  if (text.length <= RESULT_CAP_CHARS) return text;
  const dir =
    typeof dirOrOptions === "string" ? dirOrOptions : (dirOrOptions?.dir ?? defaultSpillDir());
  const owner = typeof dirOrOptions === "string" ? undefined : dirOrOptions?.owner;
  try {
    const pretty =
      typeof result === "string"
        ? result
        : JSON.stringify(
            result,
            (_, value) =>
              typeof value === "string" && value.length > 500 && value.includes("\n")
                ? value.split("\n")
                : value,
            2,
          );
    const stamp = new Date().toISOString().replace(/[:.]/g, "-");
    const safeTool = toolId.replace(/[^A-Za-z0-9_-]/g, "_");
    const ext = typeof result === "string" ? "txt" : "json";
    const spillId = `${safeTool}-${stamp}-${randomBytes(12).toString("hex")}.${ext}`;
    const path = join(dir, spillId);
    mkdirSync(dir, { recursive: true });
    writeFileSync(path, pretty, "utf8");
    registerSpill(spillId, { path, owner, createdAt: Date.now() });
    prune(dir);
    const keys = result && typeof result === "object" ? outline(result) : undefined;
    const head = pretty.slice(0, HEAD_CHARS - (keys?.length ?? 0));
    return JSON.stringify({
      spilled: true,
      spillId,
      note: `The ${text.length}-character result is over the ${RESULT_CAP_CHARS} cap. Read it in parts from any machine with look({ kind: "spill", spillId: "${spillId}", offset: 0, limit: ${DEFAULT_READ_LIMIT} }) (or pass match to search lines).`,
      path,
      chars: pretty.length,
      lines: pretty.split("\n").length,
      bytes: Buffer.byteLength(pretty),
      keys,
      head: head.slice(0, head.lastIndexOf("\n") + 1 || HEAD_CHARS),
    });
  } catch (error) {
    console.error("tool-output spill failed", error);
    return text;
  }
}

export function readSpill(options: {
  readonly id: string;
  readonly offset?: number;
  readonly limit?: number;
  readonly match?: string;
  readonly owner?: string;
  readonly dir?: string;
}) {
  const { id, owner } = options;
  if (!VALID_SPILL_ID.test(id) || id === "." || id === "..")
    return { isError: true, content: "Invalid spillId." } as const;
  const entry = spillRegistry.get(id);
  let filePath: string;
  if (entry) {
    if (entry.owner && owner && entry.owner !== owner)
      return {
        isError: true,
        content: "Spilled output is not accessible to this caller.",
      } as const;
    filePath = entry.path;
  } else if (!owner || owner === "local") {
    filePath = join(options.dir ?? defaultSpillDir(), id);
  } else {
    return { isError: true, content: "Spilled output not found." } as const;
  }
  let raw: string;
  try {
    raw = readFileSync(filePath, "utf8");
  } catch {
    return { isError: true, content: "Spilled output not found." } as const;
  }
  if (options.match) {
    const needle = options.match.toLowerCase();
    const lines = raw.split("\n");
    const matches: Array<{ line: number; offset: number; text: string }> = [];
    let totalMatches = 0;
    let charOffset = 0;
    let usedChars = 0;
    let truncated = false;
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i]!;
      if (line.toLowerCase().includes(needle)) {
        totalMatches++;
        const snippet = line.length > 400 ? `${line.slice(0, 400)}…` : line;
        const entryCost = JSON.stringify(snippet).length + 40;
        if (!truncated && usedChars + entryCost <= CHUNK_RESPONSE_BUDGET - 400) {
          matches.push({ line: i + 1, offset: charOffset, text: snippet });
          usedChars += entryCost;
        } else {
          truncated = true;
        }
      }
      charOffset += line.length + 1;
    }
    return {
      spillId: id,
      match: options.match,
      totalMatches,
      shownMatches: matches.length,
      truncated,
      totalChars: raw.length,
      totalLines: lines.length,
      matches,
    };
  }
  const offset = Math.max(0, Math.min(options.offset ?? 0, raw.length));
  const requestedLimit = Math.max(1, Math.min(options.limit ?? DEFAULT_READ_LIMIT, MAX_READ_LIMIT));
  let end = Math.min(raw.length, offset + requestedLimit);
  const buildChunk = (sliceEnd: number) => ({
    spillId: id,
    offset,
    end: sliceEnd,
    totalChars: raw.length,
    nextOffset: sliceEnd < raw.length ? sliceEnd : null,
    done: sliceEnd >= raw.length,
    content: raw.slice(offset, sliceEnd),
  });
  let chunk = buildChunk(end);
  if (JSON.stringify(chunk).length > CHUNK_RESPONSE_BUDGET && end > offset + 1) {
    let low = offset + 1;
    let high = end;
    while (low < high) {
      const mid = Math.ceil((low + high) / 2);
      if (JSON.stringify(buildChunk(mid)).length <= CHUNK_RESPONSE_BUDGET) low = mid;
      else high = mid - 1;
    }
    end = low;
    chunk = buildChunk(end);
  }
  return chunk;
}

function registerSpill(id: string, entry: SpillEntry): void {
  const cutoff = Date.now() - KEEP_MS;
  for (const [key, value] of spillRegistry) {
    if (value.createdAt < cutoff) spillRegistry.delete(key);
  }
  spillRegistry.set(id, entry);
  while (spillRegistry.size > MAX_REGISTRY_ENTRIES) {
    const oldest = spillRegistry.keys().next().value;
    if (oldest === undefined) break;
    spillRegistry.delete(oldest);
  }
}

function outline(result: object): string {
  return Object.entries(result)
    .map(([key, value]) => {
      const sample = Array.isArray(value) ? value[0] : value;
      const count = Array.isArray(value) ? ` [${value.length}]` : "";
      const names =
        sample && typeof sample === "object" ? ` {${Object.keys(sample).join(", ")}}` : "";
      return key + count + names;
    })
    .join(", ")
    .slice(0, KEYS_CHARS);
}

function prune(dir: string): void {
  const cutoff = Date.now() - KEEP_MS;
  for (const name of readdirSync(dir)) {
    const path = join(dir, name);
    if (statSync(path).mtimeMs < cutoff) unlinkSync(path);
  }
}
