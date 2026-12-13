import {
  documentKeySchema,
  feedDepSchema,
  receiptSchema,
  persistedReceiptSchema,
  projectReceipt,
  type FeedDep,
} from "@pe/host-contracts/agent";
import { and, asc, desc, eq, gt, inArray, lte, max, min, or, sql } from "drizzle-orm";
import {
  peDbSchema,
  yieldEventLoop,
  type PeDb,
  type PeDbConnection,
} from "@pe/host-internal/sqlite";

import { z } from "zod";

/**
 * One published host fact (`pe.db` `host_fact`, ADR 0067): the host's one sequenced, durable,
 * replayable record, so every surface sees the same history in the same order. `seq` is monotonic
 * across restarts. A reader keeps the last `seq` it applied and resumes after it
 * (`/feed?after=<seq>`), so a reconnect neither misses nor double-applies. Retention drops the oldest
 * rows: an `after` below the floor reads as a gap, and the reader re-reads its owner's snapshot.
 */
export const hostEventSchema = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("receipt"), receipt: receiptSchema }),
  z.strictObject({
    kind: z.literal("document-lifecycle"),
    action: z.enum(["document-opened", "document-closed", "document-moved"]),
    document: documentKeySchema,
    next: documentKeySchema.nullable(),
    lifetime: z.string(),
  }),
  /** One committed Work revision: `key` is the Work's address (`workKey`). */
  z.strictObject({
    kind: z.literal("work"),
    key: z.string().min(1),
    revision: z.number().int().nonnegative(),
  }),
  /**
   * A reading's source changed: whoever holds a value read under `key` or holding `dep` reads it
   * again. The appender names `dep` (Seam 2); the feed never guesses it from `key`.
   */
  z.strictObject({ kind: z.literal("reading"), key: z.string().min(1), dep: feedDepSchema }),
]);
export type HostEvent = z.infer<typeof hostEventSchema>;

const hostFactEntrySchema = z.strictObject({
  seq: z.number().int().positive(),
  at: z.iso.datetime(),
  event: hostEventSchema,
});
export type HostFactEntry = z.infer<typeof hostFactEntrySchema>;

const { hostFact, kv } = peDbSchema;
const RETAIN_FACTS = 50_000;
const PAGE = 1_000;
const floorKey = { ns: "meta", key: "host_fact_floor" };
const factBodyKind = sql<string>`json_extract(${hostFact.payloadJson}, '$.body.kind')`;

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const CORE_RECEIPT_FALLBACK_UUID = "00000000-0000-4000-8000-000000000000";

const decodeReceiptPayload = (row: typeof hostFact.$inferSelect, payload: unknown) => {
  const legacy = persistedReceiptSchema.safeParse(payload);
  if (legacy.success) return { kind: "receipt", receipt: projectReceipt(legacy.data) };
  // Core `@pe/host-core` journal publishes `{ id, deps, receipt: ActionReceipt }` rows directly.
  if (
    typeof payload === "object" &&
    payload !== null &&
    "receipt" in payload &&
    typeof (payload as { id?: unknown }).id === "string"
  ) {
    const raw = payload as { readonly id: string; readonly receipt: unknown };
    const value =
      raw.receipt && typeof raw.receipt === "object" && "claims" in raw.receipt
        ? (({ claims: _claims, ...rest }) => rest)(raw.receipt as Record<string, unknown>)
        : raw.receipt;
    const envelopeId = UUID_RE.test(raw.id) ? raw.id : CORE_RECEIPT_FALLBACK_UUID;
    const wrapped = persistedReceiptSchema.safeParse({
      schema: 1,
      id: envelopeId,
      revision: row.seq,
      at: new Date(row.createdMs).toISOString(),
      stamp: null,
      join: { requestId: envelopeId },
      body: { kind: "action", value },
    });
    if (wrapped.success) return { kind: "receipt", receipt: projectReceipt(wrapped.data) };
  }
  return null;
};

const decodeWorkPayload = (payload: unknown) => {
  if (typeof payload !== "object" || payload === null) return null;
  const raw = payload as {
    readonly kind?: unknown;
    readonly key?: unknown;
    readonly revision?: unknown;
  };
  if (raw.kind === "work" && typeof raw.key === "string" && typeof raw.revision === "number") {
    return { kind: "work" as const, key: raw.key, revision: raw.revision };
  }
  return null;
};

const decode = (row: typeof hostFact.$inferSelect): HostFactEntry | null => {
  try {
    const payload: unknown = JSON.parse(row.payloadJson);
    const event =
      row.kind === "receipt"
        ? decodeReceiptPayload(row, payload)
        : row.kind === "work"
          ? decodeWorkPayload(payload)
          : payload;
    if (!event) return null;
    return hostFactEntrySchema.parse({
      seq: row.seq,
      at: new Date(row.createdMs).toISOString(),
      event,
    });
  } catch {
    return null;
  }
};

/** Selective pruning can leave an older action below a deleted fact. Move the floor monotonically. */
function raiseFactFloor(db: PeDbConnection, deleted: readonly { readonly seq: number }[]) {
  if (!deleted.length) return;
  const next = deleted.reduce((floor, row) => Math.max(floor, row.seq + 1), 0);
  db.insert(kv)
    .values({ ...floorKey, value: String(next) })
    .onConflictDoUpdate({
      target: [kv.ns, kv.key],
      set: {
        value: sql`cast(max(cast(${kv.value} as integer), cast(excluded.value as integer)) as text)`,
      },
    })
    .run();
}

const lastSeq = (db: PeDbConnection) =>
  db
    .select({ last: max(hostFact.seq) })
    .from(hostFact)
    .limit(1)
    .get()?.last ?? 0;

type AuthoredEvent = Extract<HostEvent, { kind: "document-lifecycle" | "reading" }>;

/** Committed receipts, Work and host-owned events share one publication order. */
export class HostFacts {
  private readonly listeners = new Set<(entry: HostFactEntry) => void>();
  private delivered?: number;
  private sincePrune = 0;
  private appended = Promise.resolve();
  private publishing?: Promise<void>;
  private pending = false;

  constructor(
    private readonly open: () => PeDb,
    private readonly now: () => number,
    private readonly onCommitted?: (
      entries: ReadonlyArray<{ readonly dep: FeedDep; readonly seq: number }>,
    ) => void,
    private readonly retention: { readonly retainFacts?: number; readonly page?: number } = {},
  ) {}

  private get handle(): PeDb {
    const db = this.open();
    this.delivered ??= lastSeq(db.db);
    return db;
  }

  get last(): number {
    return lastSeq(this.handle.db);
  }

  get floor(): number {
    const { db } = this.handle;
    const oldest = db
      .select({ seq: min(hostFact.seq) })
      .from(hostFact)
      .limit(1)
      .get()?.seq;
    const row = db
      .select({ value: kv.value })
      .from(kv)
      .where(and(eq(kv.ns, floorKey.ns), eq(kv.key, floorKey.key)))
      .limit(1)
      .get();
    return Math.max(Number(row?.value ?? 0), oldest ?? this.last + 1);
  }

  append(event: AuthoredEvent): void {
    void this.appendAll([event]).catch((error) => console.error("Host fact append failed", error));
  }

  /** A census lands together. Calls from synchronous subscriptions queue behind earlier writers. */
  appendAll(events: readonly AuthoredEvent[]): Promise<void> {
    if (!events.length) return Promise.resolve();
    const written = this.appended.then(async () => {
      const committed = this.handle.transaction("host-fact.append", (tx) => {
        const landed: Array<{ readonly dep: FeedDep; readonly seq: number }> = [];
        for (const event of events) {
          const inserted = tx
            .insert(hostFact)
            .values({
              kind: event.kind,
              payloadJson: JSON.stringify(event),
              createdMs: this.now(),
            })
            .returning({ seq: hostFact.seq })
            .get();
          if (inserted && event.kind === "reading") {
            landed.push({ dep: event.dep, seq: inserted.seq });
          }
        }
        return landed;
      });
      if (committed.length > 0) this.onCommitted?.(committed);
      await yieldEventLoop();
      this.publish();
    });
    this.appended = written.catch(() => {});
    return written;
  }

  /** Replay is bounded. An overflow tells cursor readers to reload from the current head. */
  read(after: number, match?: (entry: HostFactEntry) => boolean) {
    const { db } = this.handle;
    const rows = db
      .select()
      .from(hostFact)
      .where(gt(hostFact.seq, after))
      .orderBy(desc(hostFact.seq))
      .limit(RETAIN_FACTS + 1)
      .all();
    const gap = after < this.floor - 1 || after > this.last || rows.length > RETAIN_FACTS;
    const entries = rows
      .slice(0, RETAIN_FACTS)
      .reverse()
      .flatMap((row) => {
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

  publish(): void {
    this.pending = true;
    if (this.publishing) return;
    this.publishing = Promise.resolve()
      .then(() => this.deliver())
      .catch((error) => console.error("Host fact publication failed", error))
      .finally(() => {
        this.publishing = undefined;
        if (this.pending) this.publish();
      });
  }

  async flush(): Promise<void> {
    await this.appended;
    while (this.publishing) await this.publishing;
  }

  private async deliver() {
    const page = this.retention.page ?? PAGE;
    const retainFacts = this.retention.retainFacts ?? RETAIN_FACTS;
    do {
      this.pending = false;
      const handle = this.handle;
      const rows = handle.db
        .select()
        .from(hostFact)
        .where(gt(hostFact.seq, this.delivered ?? 0))
        .orderBy(asc(hostFact.seq))
        .limit(page)
        .all();
      for (const row of rows) {
        this.delivered = row.seq;
        const entry = decode(row);
        if (!entry) continue;
        for (const listener of this.listeners) {
          try {
            listener(entry);
          } catch (error) {
            console.error("Host fact subscriber failed", error);
          }
        }
      }
      this.sincePrune += rows.length;
      if (this.sincePrune >= page) {
        this.sincePrune = 0;
        let deleted = 0;
        do {
          deleted = await handle.write("host-fact.retain", (tx) => {
            const cutoff = lastSeq(tx) - retainFacts;
            if (cutoff <= 0) return 0;
            // Telemetry facts are the journal's to expire. Bound SQLite's RETURNING buffer too.
            const stale = tx
              .select({ seq: hostFact.seq })
              .from(hostFact)
              .where(
                and(
                  lte(hostFact.seq, cutoff),
                  or(
                    sql`${hostFact.kind} <> 'receipt'`,
                    eq(factBodyKind, "action"),
                    sql`json_extract(${hostFact.payloadJson}, '$.receipt') IS NOT NULL`,
                  ),
                ),
              )
              .orderBy(hostFact.seq)
              .limit(page);
            const removed = tx
              .delete(hostFact)
              .where(inArray(hostFact.seq, stale))
              .returning({ seq: hostFact.seq })
              .all();
            raiseFactFloor(tx, removed);
            return removed.length;
          });
        } while (deleted === page);
      }
      if (rows.length === page) {
        this.pending = true;
        await yieldEventLoop();
      }
    } while (this.pending);
  }
}
