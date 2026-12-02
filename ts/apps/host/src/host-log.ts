import { closeSync, fstatSync, mkdirSync, openSync, readdirSync, readSync, rmSync } from "node:fs";
import { join } from "node:path";
import {
  HOST_LOG_MAX_ENTRY_BYTES,
  hostLogEntrySchema,
  type HostEvent,
  type HostLogEntry,
} from "@pe/agent-contracts";
import {
  appendStateLine,
  readState,
  serializeStateSync,
  stateKind,
  type StateDirectory,
} from "@pe/host-contracts/kinds";
import { z } from "zod";

/** 8 segments of 8 MiB: the newest ~64 MiB of host history replays; older reads as a gap. */
const HOST_LOG_LIMITS = {
  segmentBytes: 8 * 1024 * 1024,
  segments: 8,
  entryBytes: HOST_LOG_MAX_ENTRY_BYTES,
};

/** A segment is named by the first id it was opened for, so the floor survives an emptied file. */
const segmentName = (first: number) => `${String(first).padStart(16, "0")}.jsonl`;
const hostLogHeaderSchema = hostLogEntrySchema.pick({ id: true }).strip();
type Cursor = { last: number; bytes: number };
const segmentKind = stateKind<unknown, [number]>({
  schema: z.unknown(),
  place: () => "Host history",
  segments: (first: number) => [segmentName(first)],
});

// Segment IDs are monotonic. Walk back from EOF past torn rows to the last reserved ID.
function segmentTail(path: string): Cursor {
  const file = openSync(path, "r");
  try {
    const bytes = fstatSync(file).size;
    let pending = Buffer.alloc(0);
    for (let end = bytes; end > 0; ) {
      const start = Math.max(0, end - 4096);
      const block = Buffer.allocUnsafe(end - start);
      const count = readSync(file, block, 0, block.length, start);
      if (count !== block.length) throw Error("Host log changed while reading its tail");
      const joined = Buffer.concat([block, pending]);
      let right = joined.length;
      for (;;) {
        const left = right > 0 ? joined.lastIndexOf(10, right - 1) : -1;
        if (left < 0 && start > 0) {
          pending = joined.subarray(0, right);
          break;
        }
        if (right > left + 1) {
          try {
            const header = hostLogHeaderSchema.safeParse(
              JSON.parse(joined.toString("utf8", left + 1, right)),
            );
            if (header.success) return { last: header.data.id, bytes };
          } catch {
            // A broken row can follow the last reserved ID.
          }
        }
        if (left < 0) break;
        right = left;
      }
      end = start;
    }
    return { last: 0, bytes };
  } finally {
    closeSync(file);
  }
}

function oversize(event: HostEvent, bytes: number): HostEvent {
  if (event.kind === "receipt")
    return {
      kind: "oversize",
      of: "receipt",
      ref: { id: event.receipt.id, revision: event.receipt.revision },
      bytes,
    };
  return event;
}

/**
 * The host log (`HostLogEntry` in `@pe/agent-contracts`): append-only JSONL segments, one writer.
 * Appends and subscriber delivery are synchronous, so every subscriber sees id order.
 */
export class HostLog {
  private segments: number[] = [];
  private lastId = 0;
  private readonly listeners = new Set<(entry: HostLogEntry) => void>();

  constructor(
    private readonly storage: StateDirectory,
    /** The host runtime's clock for entry times. */
    private readonly now: () => number,
    private readonly limits = HOST_LOG_LIMITS,
  ) {
    mkdirSync(this.dir, { recursive: true });
    this.scanSegments();
    try {
      this.readTail();
    } catch {
      // An unavailable tail can be retried by the next append.
    }
  }

  private scanSegments() {
    this.segments = readdirSync(this.dir)
      .filter((name) => /^\d{16}\.jsonl$/.test(name))
      .map((name) => Number(name.slice(0, 16)))
      .sort((a, b) => a - b);
  }

  private readTail(): Cursor {
    const first = this.segments.at(-1);
    if (first === undefined) return { last: 0, bytes: 0 };
    const cursor = segmentTail(segmentKind.in(this.storage, first).path);
    this.lastId = Math.max(this.lastId, first - 1, cursor.last);
    return cursor;
  }

  /** The last id appended; a reader that applied it is current. */
  get last() {
    return this.lastId;
  }
  /** The lowest id retention still keeps. */
  get floor() {
    return this.segments[0] ?? this.lastId + 1;
  }

  append(event: HostEvent): HostLogEntry {
    const entry = serializeStateSync(this.storage.path, () => this.write(event));
    for (const listener of this.listeners) {
      try {
        listener(entry);
      } catch (error) {
        console.error("Host log subscriber failed", error);
      }
    }
    return entry;
  }

  private write(event: HostEvent): HostLogEntry {
    this.scanSegments();
    const cursor = this.readTail();
    const id = this.lastId + 1;
    const at = new Date(this.now()).toISOString();
    let entry: HostLogEntry = { id, at, event };
    let line = JSON.stringify(entry);
    const bytes = Buffer.byteLength(line);
    if (bytes > this.limits.entryBytes) {
      entry = { id, at, event: oversize(event, bytes) };
      line = JSON.stringify(entry);
    }
    const tail = this.segments.at(-1);
    const rotate = tail === undefined || cursor.bytes >= this.limits.segmentBytes;
    const first = rotate ? id : tail;
    appendStateLine(segmentKind.in(this.storage, first).path, line);
    this.lastId = id;
    if (rotate) {
      this.segments.push(first);
      while (this.segments.length > this.limits.segments)
        rmSync(join(this.dir, segmentName(this.segments.shift()!)), { force: true });
    }
    return entry;
  }

  private get dir() {
    return this.storage.path;
  }

  /** Entries after `after`, oldest first. `gap` says retention already dropped some of them. */
  read(
    after: number,
    match?: (entry: HostLogEntry) => boolean,
  ): { gap: boolean; entries: HostLogEntry[] } {
    const entries: HostLogEntry[] = [];
    let gap = after < this.floor - 1 || after > this.lastId;
    this.segments.forEach((segment, i) => {
      const next = this.segments[i + 1];
      if ((next ?? Infinity) - 1 <= after) return;
      const rows = this.rows(segment);
      if (rows.dropped || rows.unavailable || (next && rows.last < next - 1)) gap = true;

      for (const entry of rows.entries)
        if (entry.id > after && (!match || match(entry))) entries.push(entry);
    });
    return { gap, entries };
  }

  subscribe(listener: (entry: HostLogEntry) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  private rows(first: number) {
    let last = first - 1;
    let dropped = false;
    const result = readState(segmentKind.in(this.storage, first).path, (bytes) => {
      const text = bytes.toString("utf8");
      const entries: HostLogEntry[] = [];
      for (const line of text.split("\n")) {
        if (!line) continue;
        try {
          const raw: unknown = JSON.parse(line);
          // The cursor remains reserved even when its event cannot be read.
          const header = hostLogHeaderSchema.safeParse(raw);
          if (header.success) last = Math.max(last, header.data.id);
          entries.push(hostLogEntrySchema.parse(raw));
        } catch {
          dropped = true;
        }
      }
      if (dropped && !entries.length)
        throw Error("Host history contains no current-format records");
      return {
        entries,
        last,
        dropped,
      };
    });
    if (result.kind === "ok") return { ...result.value, unavailable: undefined };
    return {
      entries: [],
      last,
      dropped,
      unavailable: result.kind === "unavailable" ? result.error : undefined,
    };
  }
}
