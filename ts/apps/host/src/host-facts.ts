import {
  hostFactEntrySchema,
  persistedReceiptSchema,
  projectReceipt,
  type HostEvent,
  type HostFactEntry,
} from "@pe/agent-contracts";
import type { PeDb } from "@pe/host-internal/sqlite";

/** The newest rows `host_fact` keeps; older publications read as a gap below the floor. */
const RETAIN_FACTS = 50_000;

type Row = {
  readonly seq: number;
  readonly kind: string;
  readonly payload_json: string;
  readonly created_ms: number;
};

const decode = (row: Row): HostFactEntry | null => {
  try {
    const payload: unknown = JSON.parse(row.payload_json);
    const event: unknown =
      row.kind === "receipt"
        ? { kind: "receipt", receipt: projectReceipt(persistedReceiptSchema.parse(payload)) }
        : payload;
    return hostFactEntrySchema.parse({
      seq: row.seq,
      at: new Date(row.created_ms).toISOString(),
      event,
    });
  } catch {
    return null;
  }
};

/**
 * The host's publication order over `pe.db` `host_fact`: every committed receipt revision (the action
 * journal writes those rows in its own commit) and every document lifecycle event. Delivery is
 * synchronous and in `seq` order; `publish()` hands subscribers whatever committed since the last
 * delivery, so a writer outside this class needs only to call it after its commit.
 */
const lastSeq = (db: PeDb) =>
  (
    db.raw.prepare("SELECT coalesce(max(seq), 0) AS last FROM host_fact").get() as {
      readonly last: number;
    }
  ).last;

export class HostFacts {
  private readonly listeners = new Set<(entry: HostFactEntry) => void>();
  private delivered?: number;
  private sincePrune = 0;

  constructor(
    /** Opened on each use, so a `pe.db` that cannot open fails that use and the next retries. */
    private readonly open: () => PeDb,
    private readonly now: () => number,
  ) {}

  /** Delivery starts at the newest row the first successful open sees. */
  private get db(): PeDb {
    const db = this.open();
    this.delivered ??= lastSeq(db);
    return db;
  }

  /** The newest `seq` committed; a reader that applied it is current. */
  get last(): number {
    return lastSeq(this.db);
  }
  /** The lowest `seq` retention still keeps. */
  get floor(): number {
    const row = this.db.raw.prepare("SELECT min(seq) AS floor FROM host_fact").get() as {
      readonly floor: number | null;
    };
    return row.floor ?? this.last + 1;
  }

  /** Commit one document lifecycle event (and where that document now is), then publish it. */
  append(event: Extract<HostEvent, { kind: "document-lifecycle" }>): HostFactEntry {
    const now = this.now();
    const seq = this.db.transaction("host-fact.append", (raw) => {
      if (event.next !== null)
        raw
          .prepare(
            `INSERT INTO place (document_key, lifetime, updated_ms) VALUES (?, ?, ?)
             ON CONFLICT (document_key) DO UPDATE SET lifetime = excluded.lifetime, updated_ms = excluded.updated_ms`,
          )
          .run(event.next, event.lifetime, now);
      return (
        raw
          .prepare(
            "INSERT INTO host_fact (kind, payload_json, created_ms) VALUES (?, ?, ?) RETURNING seq",
          )
          .get(event.kind, JSON.stringify(event), now) as { readonly seq: number }
      ).seq;
    });
    this.publish();
    return { seq, at: new Date(now).toISOString(), event };
  }

  /** Rows after `after`, oldest first. `gap` says retention already dropped some of them. */
  read(after: number, match?: (entry: HostFactEntry) => boolean) {
    const gap = after < this.floor - 1 || after > this.last;
    const entries = (
      this.db.raw
        .prepare(
          "SELECT seq, kind, payload_json, created_ms FROM host_fact WHERE seq > ? ORDER BY seq",
        )
        .all(after) as unknown as Row[]
    ).flatMap((row) => {
      const entry = decode(row);
      return entry && (!match || match(entry)) ? [entry] : [];
    });
    return { gap, entries };
  }

  subscribe(listener: (entry: HostFactEntry) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  /** Deliver every row committed since the last delivery, then bound retention. */
  publish(): void {
    void this.db;
    const { entries } = this.read(this.delivered!);
    for (const entry of entries) {
      this.delivered = entry.seq;
      for (const listener of this.listeners) {
        try {
          listener(entry);
        } catch (error) {
          console.error("Host fact subscriber failed", error);
        }
      }
    }
    this.sincePrune += entries.length;
    if (this.sincePrune < 1000) return;
    this.sincePrune = 0;
    // Telemetry facts are the journal's to expire; here only publications past the window go.
    this.db.transaction("host-fact.retain", (raw) =>
      raw
        .prepare(
          `DELETE FROM host_fact WHERE seq <= (SELECT max(seq) FROM host_fact) - ?
             AND (kind <> 'receipt' OR json_extract(payload_json, '$.body.kind') = 'action')`,
        )
        .run(RETAIN_FACTS),
    );
  }
}
