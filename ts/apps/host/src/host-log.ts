import { appendFileSync, mkdirSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  HOST_LOG_MAX_ENTRY_BYTES,
  hostLogEntrySchema,
  type HostEvent,
  type HostLogEntry,
} from "@pe/agent-contracts";
import {
  readState,
  stateKind,
  type StateDirectory,
  type StateUnavailable,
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
const segmentKind = stateKind<unknown, [number]>({
  schema: z.unknown(),
  place: () => "Host history",
  segments: (first: number) => [segmentName(first)],
});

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
  private readonly segments: { first: number; bytes: number }[];
  private lastId = 0;
  private tailUnavailable: StateUnavailable | undefined;
  private readonly listeners = new Set<(entry: HostLogEntry) => void>();

  constructor(
    private readonly storage: StateDirectory,
    /** The host runtime's clock for entry times. */
    private readonly now: () => number,
    private readonly limits = HOST_LOG_LIMITS,
  ) {
    const dir = this.dir;
    mkdirSync(dir, { recursive: true });
    this.segments = readdirSync(dir)
      .filter((name) => /^\d{16}\.jsonl$/.test(name))
      .map((name) => ({ first: Number(name.slice(0, 16)), bytes: statSync(join(dir, name)).size }))
      .sort((a, b) => a.first - b.first);
    this.restoreTail();
  }

  private restoreTail() {
    const tail = this.segments.at(-1);
    if (!tail) return;
    const recovered = this.rows(tail.first);
    this.tailUnavailable = recovered.unavailable;
    if (this.tailUnavailable) return;
    this.lastId = recovered.last;
    if (recovered.reset && this.lastId >= tail.first) {
      tail.bytes = 0;
      // A new empty segment reserves the last observed id even if we shut down before appending.
      this.open(this.lastId + 1);
    } else if (recovered.needsNewline) {
      appendFileSync(join(this.dir, segmentName(tail.first)), "\n");
      tail.bytes++;
    }
  }

  /** The last id appended; a reader that applied it is current. */
  get last() {
    return this.lastId;
  }
  /** The lowest id retention still keeps. */
  get floor() {
    return this.segments[0]?.first ?? this.lastId + 1;
  }

  append(event: HostEvent): HostLogEntry {
    if (this.tailUnavailable) this.restoreTail();
    if (this.tailUnavailable) throw this.tailUnavailable;
    const id = this.lastId + 1;
    const at = new Date(this.now()).toISOString();
    let entry: HostLogEntry = { id, at, event };
    let line = JSON.stringify(entry);
    const bytes = Buffer.byteLength(line);
    if (bytes > this.limits.entryBytes) {
      entry = { id, at, event: oversize(event, bytes) };
      line = JSON.stringify(entry);
    }
    let tail = this.segments.at(-1);
    if (!tail || tail.bytes >= this.limits.segmentBytes) tail = this.open(id);
    appendFileSync(join(this.dir, segmentName(tail.first)), `${line}\n`);
    tail.bytes += Buffer.byteLength(line) + 1;
    this.lastId = id;
    for (const listener of this.listeners) {
      try {
        listener(entry);
      } catch (error) {
        console.error("Host log subscriber failed", error);
      }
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
      if ((next?.first ?? Infinity) - 1 <= after) return;
      const rows = this.rows(segment.first);
      if (rows.dropped || rows.unavailable || (next && rows.last < next.first - 1)) gap = true;
      if (rows.reset && !next && this.lastId >= segment.first) {
        segment.bytes = 0;
        this.open(this.lastId + 1);
      }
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

  private open(first: number) {
    const segment = { first, bytes: 0 };
    if (this.segments.at(-1)?.first !== first) this.segments.push(segment);
    writeFileSync(join(this.dir, segmentName(first)), "", { flag: "a" });
    while (this.segments.length > this.limits.segments)
      rmSync(join(this.dir, segmentName(this.segments.shift()!.first)), { force: true });
    return this.segments.at(-1)!;
  }

  private rows(first: number) {
    let last = first - 1;
    const result = readState(
      segmentKind.in(this.storage, first).path,
      (bytes) => {
        const text = bytes.toString("utf8");
        const entries: HostLogEntry[] = [];
        let invalid = false;
        for (const line of text.split("\n")) {
          if (!line) continue;
          try {
            const raw: unknown = JSON.parse(line);
            // The cursor remains reserved even when its event cannot be read.
            const header = hostLogHeaderSchema.safeParse(raw);
            if (header.success) last = Math.max(last, header.data.id);
            entries.push(hostLogEntrySchema.parse(raw));
          } catch {
            invalid = true;
          }
        }
        if (invalid && !entries.length)
          throw Error("Host history contains no current-format records");
        return {
          entries,
          last,
          dropped: invalid,
          reset: false,
          needsNewline: !!text && !text.endsWith("\n"),
        };
      },
      () => ({
        bytes: "",
        value: { entries: [], last, dropped: true, reset: true, needsNewline: false },
      }),
    );
    if (result.kind === "ok") return { ...result.value, unavailable: undefined };
    return {
      entries: [],
      last,
      reset: false,
      dropped: false,
      needsNewline: false,
      unavailable: result.kind === "unavailable" ? result.error : undefined,
    };
  }
}

const hostLogHeaderSchema = hostLogEntrySchema.pick({ id: true }).strip();
