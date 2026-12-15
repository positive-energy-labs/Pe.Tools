import * as Agent from "@pe/host-contracts/agent";

import {
  peDbSchema,
  yieldEventLoop,
  type PeDb,
  type PeDbConnection,
} from "@pe/host-internal/sqlite";
import { and, asc, desc, eq, gt, inArray, lte, max, min, notInArray, or, sql } from "drizzle-orm";

import { z } from "zod";

import { executionTargetSchema, type ExecutionTarget } from "@pe/host-contracts/agent/target";

type RetainedOriginalTarget = z.infer<typeof Agent.retainedOriginalTargetSchema>;

/** A narrow projection of script result evidence, including retained string-only results. */
export const scriptHoldResultSchema = z.object({
  held: z.string(),
  heldDetails: z
    .strictObject({
      origin: Agent.holdOriginSchema.nullable(),
      documents: z
        .array(
          z.strictObject({
            act: Agent.guardedActSchema,
            documentKey: Agent.documentKeySchema.nullable(),
          }),
        )
        .min(1),
    })
    .nullish(),
});

type ReceiptTarget = ExecutionTarget | z.infer<typeof Agent.unavailableOriginalTargetSchema>;

function projectReceiptTarget(original: RetainedOriginalTarget): ReceiptTarget {
  // A restored row is the target it was admitted with: its exact key and fence are the act a
  // recovered step carries (owner ruling 5). Only a retained session incarnation is unavailable.
  const fresh = executionTargetSchema.safeParse(original);
  return fresh.success ? fresh.data : { kind: "unavailable-original", original };
}

/** Storage owns this decoder. Live identity schema changes cannot discard retained evidence. */
const persistedActionReceiptSchema = Agent.receiptStates(
  Agent.retainedAttempt.extend({
    retirements: Agent.retainedAttempt.shape.retirements.removeDefault(),
    effects: Agent.retainedFootprintSchema,
    consumes: z.array(Agent.retainedConsumedSchema),
  }),
);
export const receiptStampSchema = z
  .strictObject({
    installId: z.uuid(),
    processSessionId: z.uuid(),
    component: Agent.receiptComponentSchema,
    lane: z.enum(["dev", "installed"]),
    version: Agent.receiptLabelSchema,
    build: Agent.receiptLabelSchema,
    commit: z.string().regex(/^[0-9a-f]{40}$/),
  })
  .readonly();
export type ReceiptStamp = z.infer<typeof receiptStampSchema>;
export const receiptJoinSchema = z
  .strictObject({
    actionId: z.uuid().optional(),
    requestId: z.uuid(),
    parentRequestId: z.uuid().optional(),
    browserSessionId: z.uuid().optional(),
    threadId: z.uuid().optional(),
    turnId: z.uuid().optional(),
  })
  .readonly();
export type ReceiptJoin = z.infer<typeof receiptJoinSchema>;

export type ReceiptFact = Exclude<Agent.ReceiptBody, { kind: "action" }>;
const { usage, diagnostic, native } = Agent.nativeProducerBodies;
/** Native producer; the host owns the installation and verifies the process identity and lane. */
export const receiptProducerSchema = z.strictObject({
  schema: z.literal(1),
  id: z.uuid(),
  at: z.iso.datetime(),
  join: z.strictObject({ requestId: z.uuid() }),
  body: z.discriminatedUnion("kind", [usage, diagnostic, native]),
  emitter: z.strictObject({
    version: z.string().max(128).nullable(),
    build: z.string().max(128).nullable(),
    commit: z.string().max(128).nullable(),
  }),
});
export type ReceiptProducer = z.infer<typeof receiptProducerSchema>;
const receiptEnvelope = z.strictObject({
  schema: z.literal(1),
  id: z.uuid(),
  revision: z.number().int().positive(),
  at: z.iso.datetime(),
  // Historical/local-only evidence has no admitted emitter identity. Never backfill it with
  // the current host's build. Export requires a non-null stamp.
  stamp: receiptStampSchema.nullable(),
  join: receiptJoinSchema,
  body: Agent.receiptBodySchema,
});
const checkReceiptJoin = (row: {
  body: { kind: string } | { kind: "native"; localRef: { requestId: string } };
  join: { requestId: string };
}) =>
  row.body.kind !== "native" ||
  ("localRef" in row.body && row.body.localRef.requestId === row.join.requestId);
const joinMismatch = "Native receipt joins must retain the exact SDK request UUID";
export const receiptSchema = receiptEnvelope.refine(checkReceiptJoin, joinMismatch).readonly();
export type Receipt = z.infer<typeof receiptSchema>;
const [actionBody, ...otherBodies] = Agent.receiptBodySchema.options;
export const persistedReceiptSchema = receiptEnvelope
  .extend({
    body: z.discriminatedUnion("kind", [
      actionBody.extend({ value: persistedActionReceiptSchema }),
      ...otherBodies,
    ]),
  })
  .refine(checkReceiptJoin, joinMismatch)
  .readonly();
export type PersistedReceipt = z.infer<typeof persistedReceiptSchema>;
export function projectReceipt(receipt: PersistedReceipt): Receipt {
  return {
    ...receipt,
    body:
      receipt.body.kind === "action"
        ? {
            kind: "action",
            value: Agent.actionReceiptSchema.parse({
              ...receipt.body.value,
              target: projectReceiptTarget(receipt.body.value.target),
            }),
          }
        : receipt.body,
  };
}

export function receiptsForWork<
  R extends {
    consumes: z.output<typeof Agent.retainedConsumedSchema>[];
    refusal?: z.output<typeof Agent.retainedRefusalSchema>;
  },
>(rows: readonly R[], key: import("@pe/host-contracts/agent/route-state").WorkKey): R[] {
  const matches = (items: z.output<typeof Agent.retainedConsumedSchema>[]) =>
    items.some((item) => item.kind === "work" && Agent.sameReceiptWork(item.probe.handle.key, key));
  return rows.filter(
    (row) =>
      matches(row.consumes) ||
      (row.refusal?.kind === "stale_revision" &&
        Agent.sameReceiptWork(row.refusal.handle.key, key)) ||
      (row.refusal?.kind === "stale" && matches(row.refusal.consumed)),
  );
}

/** Native spool metadata (SyncDigestStore.Occurrence). A retained hash is a reference, never proof
 * that its bytes still exist. Long sequence bounds stay decimal strings across the JS boundary. */
const hash = z.string().regex(/^[a-f0-9]{64}$/);
export const occurrenceSchema = z
  .strictObject({
    Id: z.uuid(),
    At: z.iso.datetime({ offset: true }),
    Action: z.enum(Agent.nativeDocumentActions),
    DocumentKey: Agent.documentKeySchema,
    OpenId: z.string().nullable(),
    Fence: z
      .strictObject({
        IncarnationId: z.string(),
        OpenId: z.string(),
        KeyEpoch: z.int().nonnegative(),
      })
      .nullable(),
    Source: z.string().nullable(),
    Status: z.enum(["succeeded", "failed", "cancelled"]).nullable(),
    Outcome: z
      .enum([
        "succeeded",
        "failed",
        "cancelled",
        "collect-failed",
        "store-failed",
        "skipped-zero-change",
        "skipped-policy",
      ])
      .nullable(),
    Synchronizer: z.string().nullable(),
    ContentId: hash.nullable(),
    Sha256: hash.nullable(),
    Bytes: z
      .int()
      .positive()
      .max(32 * 1024 * 1024)
      .nullable(),
    CollectMs: z.int().nonnegative().nullable(),
    StoreMs: z.int().nonnegative().nullable(),
    ChangedElements: z.int().nonnegative().nullable(),
    IdsSample: z.array(z.string()).max(200).nullable(),
    Gaps: z
      .array(z.tuple([z.string(), z.string()]))
      .max(8)
      .nullable(),
    RequestIds: z.array(z.string()).max(64).nullable(),
    RequestId: z.string().nullable(),
    Error: z.string().nullable(),
  })
  .refine((o) => {
    const captured = o.Outcome === "succeeded";
    if (o.Fence && o.OpenId !== o.Fence.OpenId) return false;
    if ([o.ContentId, o.Sha256, o.Bytes].some((value) => (value !== null) !== captured))
      return false;
    if (o.Gaps?.length && o.ChangedElements !== null) return false;
    if (o.Action !== "document-sync") return o.Status === null && o.Outcome === null;
    if (!o.Status || !o.Outcome) return false;
    return o.Status === "succeeded"
      ? !["failed", "cancelled"].includes(o.Outcome)
      : o.Status === o.Outcome;
  });

/**
 * One published host fact (`pe.db` `host_fact`, ADR 0067): the host's one sequenced, durable,
 * replayable record, so every surface sees the same history in the same order. `seq` is monotonic
 * across restarts. A reader keeps the last `seq` it applied and resumes after it
 * (`/feed?after=<seq>`), so a reconnect neither misses nor double-applies. Retention drops the oldest
 * rows: an `after` below the floor reads as a gap, and the reader re-reads its owner's snapshot.
 */
export const hostEventSchema = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("receipt"), receipt: receiptSchema }),
  z
    .strictObject({
      kind: z.literal("document-lifecycle"),
      action: z.enum(Agent.documentActions),
      document: Agent.documentKeySchema,
      next: Agent.documentKeySchema.nullable(),
      lifetime: z.string(),
      native: occurrenceSchema.optional(),
    })
    .refine((e) =>
      e.native
        ? e.native.Action === e.action && e.native.DocumentKey === e.document
        : e.action.startsWith("inventory-"),
    ),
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
  z.strictObject({ kind: z.literal("reading"), key: z.string().min(1), dep: Agent.feedDepSchema }),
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

type AuthoredEvent =
  | Extract<HostEvent, { kind: "reading" }>
  | (Extract<HostEvent, { kind: "document-lifecycle" }> & {
      action: (typeof Agent.inventoryActions)[number];
      native?: never;
    });

const expiryKey = { ns: "meta", key: "document-expiry" };
// Earlier experimental rows never shipped. Reject them rather than guessing which gaps survived.
const expiryState = z.strictObject({
  last: z.uuid().nullable(),
  count: z.int().nonnegative(),
  unresolved: z.array(z.uuid()).max(65),
  gap: z
    .strictObject({
      id: z.uuid(),
      detected: z.int(),
      olderUnresolved: z.boolean(),
      discontinuity: z.boolean(),
    })
    .nullable(),
});
function expiryOf(db: PeDbConnection) {
  const row = db
    .select({ value: kv.value })
    .from(kv)
    .where(and(eq(kv.ns, expiryKey.ns), eq(kv.key, expiryKey.key)))
    .get();
  return row && expiryState.parse(JSON.parse(row.value));
}

export type Expiry = { count: number; ids: string[] } | "corrupt" | "unsettled";

/** The occurrence id and the feed publication commit together. A crash between a scan and its
 * acknowledgement can repeat delivery even when the same host has already expired its feed row. */
export function importOccurrences(
  tx: PeDbConnection,
  occurrences: readonly z.output<typeof occurrenceSchema>[],
  retained: readonly string[],
  now: number,
  expiry?: Expiry,
) {
  const ns = "document-occurrence";
  const landed = [];
  const acknowledged = (id: string) =>
    tx
      .select()
      .from(kv)
      .where(and(eq(kv.ns, ns), eq(kv.key, id)))
      .get();
  for (const raw of occurrences) {
    const native = occurrenceSchema.parse(raw);
    if (acknowledged(native.Id)) continue;
    const event: HostEvent = {
      kind: "document-lifecycle",
      action: native.Action,
      document: native.DocumentKey,
      next: native.Action === "document-closed" ? null : native.DocumentKey,
      lifetime: native.OpenId ?? native.Id,
      native,
    };
    const { seq } = tx
      .insert(hostFact)
      .values({ kind: event.kind, payloadJson: JSON.stringify(event), createdMs: now })
      .returning({ seq: hostFact.seq })
      .get()!;
    tx.insert(kv)
      .values({ ns, key: native.Id, value: String(seq) })
      .run();
    landed.push({ seq, dep: Agent.feedDep.document(native.DocumentKey) });
  }
  const marker = typeof expiry === "object" ? expiry : undefined;
  if (expiry || occurrences.length) {
    const old = expiryOf(tx);
    const ids = marker?.ids ?? [];
    const count = marker?.count ?? old?.count ?? 0;
    const last = ids[0] ?? old?.last ?? null;
    const complete = ids.length === Math.min(count, 65);
    const advance = marker && (!complete || old?.last !== last || old.count !== count);
    if (advance || expiry === "corrupt" || (occurrences.length && old?.unresolved.length)) {
      const delta = count - (old?.count ?? 0);
      const continuous = complete && (old?.last ? ids[delta] === old.last : count === ids.length);
      const recent = !advance ? [] : continuous ? ids.slice(0, delta) : ids;
      const prior = old?.unresolved ?? [];
      const missing = [...new Set([...recent, ...prior])].filter((id) => !acknowledged(id));
      const unresolved = missing.slice(0, 65);
      let gap = old?.gap ?? null;
      const olderUnresolved = !!gap?.olderUnresolved || missing.length > 65;
      const discontinuity =
        !!gap?.discontinuity || expiry === "corrupt" || (!!advance && !continuous);
      if (
        discontinuity !== !!gap?.discontinuity ||
        olderUnresolved !== !!gap?.olderUnresolved ||
        prior.length !== unresolved.length ||
        prior[0] !== unresolved[0]
      ) {
        gap =
          discontinuity || olderUnresolved || unresolved.length
            ? { id: last ?? crypto.randomUUID(), detected: now, olderUnresolved, discontinuity }
            : null;
        const event = { kind: "reading", key: Agent.SHELL_TIMELINE_READ, dep: Agent.feedDep.shell };
        const { seq } = tx
          .insert(hostFact)
          .values({ kind: "reading", payloadJson: JSON.stringify(event), createdMs: now })
          .returning({ seq: hostFact.seq })
          .get()!;
        landed.push({ seq, dep: event.dep });
      }
      const value = JSON.stringify({ last, count, unresolved, gap });
      tx.insert(kv)
        .values({ ...expiryKey, value })
        .onConflictDoUpdate({ target: [kv.ns, kv.key], set: { value } })
        .run();
    }
  }
  if (retained.length > 1024 || expiry === "unsettled" || expiry === "corrupt") return landed;
  tx.delete(kv)
    .where(
      and(
        eq(kv.ns, ns),
        notInArray(kv.key, [...retained, ...(marker?.ids ?? [])]),
        sql`cast(${kv.value} as integer) not in (select ${hostFact.seq} from ${hostFact})`,
      ),
    )
    .run();
  return landed;
}

/** Committed receipts, Work and host-owned events share one publication order. */
export class HostFacts {
  private readonly shutdown = new AbortController();
  readonly closed = this.shutdown.signal;

  async close() {
    await this.flush();
    this.shutdown.abort();
    this.listeners.clear();
  }

  private readonly listeners = new Set<(entry: HostFactEntry) => void>();
  private delivered: number;
  private sincePrune = 0;
  private appended = Promise.resolve();
  private publishing?: Promise<void>;
  private pending = false;

  constructor(
    private readonly open: () => PeDb,
    private readonly now: () => number,
    private readonly onCommitted?: (
      entries: ReadonlyArray<{ readonly dep: Agent.FeedDep; readonly seq: number }>,
    ) => void,
    private readonly retention: {
      readonly retainFacts?: number;
      readonly page?: number;
      readonly receiptCursor?: () => number;
    } = {},
    start = lastSeq(open().db),
  ) {
    this.delivered = start;
  }

  private get handle(): PeDb {
    return this.open();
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

  get historyGap() {
    const state = expiryOf(this.handle.db);
    return state?.gap ? { ...state.gap, unresolved: state.unresolved } : null;
  }

  importNative(
    occurrences: readonly z.output<typeof occurrenceSchema>[],
    retained: readonly string[],
    expiry?: Expiry,
  ) {
    const landed = this.handle.transaction("host-fact.native", (tx) =>
      importOccurrences(tx, occurrences, retained, this.now(), expiry),
    );
    this.onCommitted?.(landed);
    this.publish();
  }

  /** A census lands together. Calls from synchronous subscriptions queue behind earlier writers. */
  appendAll(events: readonly AuthoredEvent[]): Promise<void> {
    if (!events.length) return Promise.resolve();
    const written = this.appended.then(async () => {
      const committed = this.handle.transaction("host-fact.append", (tx) => {
        const landed: Array<{ readonly dep: Agent.FeedDep; readonly seq: number }> = [];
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
          } else if (inserted && event.kind === "document-lifecycle") {
            landed.push({ dep: Agent.feedDep.document(event.document), seq: inserted.seq });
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
    // A listener can append while we deliver. Drain that work too, including core commits
    // since the last interval.
    let writes;
    do {
      writes = this.appended;
      await writes;
      this.publish();
      while (this.publishing) await this.publishing;
    } while (writes !== this.appended);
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
        .where(gt(hostFact.seq, this.delivered))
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
            // Neither the next delivery page nor the independent receipt exporter may lose rows.
            const cutoff = Math.min(
              lastSeq(tx) - retainFacts,
              this.delivered,
              this.retention.receiptCursor?.() ?? Infinity,
            );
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
