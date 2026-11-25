import { lstatSync, readFileSync, realpathSync } from "node:fs";
import { join } from "node:path";
import { harnessEventSchema, threadExportSchema } from "@pe/agent-contracts";

import { stateKind, type StateDirectory } from "@pe/host-contracts/kinds";
import { z } from "zod";

const threadArchiveKind = stateKind({
  schema: z.unknown(),
  place: (_sha: string) => "Thread export",
  segments: (sha: string) => [".exports", `${sha}.json`],
});

import type { HostLog } from "./host-log.ts";
import { artifactRelative, sha256Hex as sha, writeArtifact } from "./page-artifacts.ts";

const inside = (root: string, path: string) => {
  artifactRelative(root, realpathSync(path));
  return path;
};

/**
 * The one path segment a thread id becomes; the id itself stays data (homes MAP slice 7).
 * Exception to "an id in a path is hashed": an id that is already a plain folder name is its own
 * segment, because the harness thread store names its folders by raw id and is do-not-invest
 * (T3-CUTOVER). The boundary that holds: no other id shape reaches a path unhashed, so a T3 id
 * (`thread:delegated-task:command%3A…`) never does.
 */
export const threadSegment = (threadId: string) =>
  /^[a-z0-9][a-z0-9_-]*$/i.test(threadId) ? threadId : sha(threadId);

/** The durable thread writer is synchronous. These reads occupy the same JS turn, so a live
 * append or metadata write cannot interleave. The captured tail may still be a running turn. */
export async function exportThread(root: StateDirectory, threadId: string, hostLog: HostLog) {
  const store = realpathSync(root.path);
  const directory = inside(store, join(store, threadSegment(threadId)));
  const sources = (["meta.json", "events.jsonl"] as const).map((path) => {
    const file = join(directory, path);
    let present = true;
    try {
      lstatSync(file);
    } catch (error) {
      if (path !== "events.jsonl" || (error as NodeJS.ErrnoException).code !== "ENOENT")
        throw error;
      present = false;
    }
    const bytes = present ? readFileSync(inside(realpathSync(directory), file)) : Buffer.alloc(0);
    return { path, present, sha256: sha(bytes), bytesBase64: bytes.toString("base64"), bytes };
  });
  const metadata: unknown = JSON.parse(sources[0]!.bytes.toString("utf8"));
  if (!metadata || typeof metadata !== "object" || !("id" in metadata) || metadata.id !== threadId)
    throw Error("Thread export metadata does not identify this thread");
  const log = sources[1]!.bytes.toString("utf8");
  if (log && !log.endsWith("\n")) throw Error("Thread export refuses an incomplete JSONL tail");
  const lines = log ? log.slice(0, -1).split("\n") : [];
  let lastSeq = 0;
  const events = lines.flatMap((line) => {
    const raw: unknown = JSON.parse(line);
    const header = z.object({ kind: z.string(), seq: z.number().int().positive() }).parse(raw);
    if (header.seq <= lastSeq) throw Error("Thread export refuses an unordered event sequence");
    lastSeq = header.seq;
    const event = harnessEventSchema.safeParse(raw);
    if (event.success) return [event.data];
    // The event view uses the current schema. Sources keep the original prompt bytes.
    if (header.kind === "prompt" || header.kind === "prompt_queued") return [];
    throw event.error;
  });
  const archive = threadExportSchema.parse({
    schemaVersion: 1,
    kind: "pea-thread",
    capturedAt: new Date().toISOString(),
    threadId,
    lastSeq,
    hostLog: {
      cursor: hostLog.last,
      ...hostLog.read(
        0,
        ({ event }) =>
          (event.kind === "thread" && event.thread === threadId) ||
          (event.kind === "oversize" && event.of === "thread" && event.ref.thread === threadId),
      ),
    },
    metadata,
    events,
    sources: sources.map(({ bytes: _bytes, ...source }) => source),
  });
  const content = JSON.stringify(archive, null, 2) + "\n";
  const sha256 = sha(content);
  await writeArtifact(store, threadArchiveKind.in(root, sha256), content);
  return new Response(content, {
    headers: {
      "content-type": "application/json; charset=utf-8",
      "content-disposition": `attachment; filename="${threadSegment(threadId)}-${sha256.slice(0, 12)}.json"`,
      "x-pe-export-sha256": sha256,
      "cache-control": "no-store",
    },
  });
}
