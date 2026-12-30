import * as Agent from "@pe/host-contracts/agent";

import {
  peDbSchema,
  yieldEventLoop,
  type PeDb,
  type PeDbConnection,
} from "@pe/host-internal/sqlite";
import { and, asc, desc, eq, gt, inArray, lte, max, min, or, sql } from "drizzle-orm";

import { z } from "zod";

import { executionTargetSchema, type ExecutionTarget } from "@pe/host-contracts/agent/target";

type RetainedOriginalTarget = z.infer<typeof Agent.retainedOriginalTargetSchema>;

type ReceiptTarget = ExecutionTarget | z.infer<typeof Agent.unavailableOriginalTargetSchema>;

function projectReceiptTarget(original: RetainedOriginalTarget): ReceiptTarget {
  const fresh = executionTargetSchema.safeParse(original);
  return fresh.success ? fresh.data : { kind: "unavailable-original", original };
}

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
    processSessionId: Agent.receiptProcessSchema,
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
      ...otherBodies.map((body) =>
        body.shape.kind.value === "usage"
          ? usage.extend({ counters: usage.shape.counters.strip() })
          : body,
      ),
    ]),
  })
  .refine(checkReceiptJoin, joinMismatch)
  .readonly();
type PersistedReceipt = z.infer<typeof persistedReceiptSchema>;
function projectReceipt(receipt: PersistedReceipt): Receipt {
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

export const hostEventSchema = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("receipt"), receipt: receiptSchema }),
  z.strictObject({
    kind: z.literal("document-lifecycle"),
    action: z.enum(["document-opened", "document-closed", "document-moved"]),
    document: Agent.documentKeySchema,
    next: Agent.documentKeySchema.nullable(),
    lifetime: z.string(),
  }),
  z.strictObject({
    kind: z.literal("document-saved"),
    document: Agent.documentKeySchema,
    fence: Agent.openFenceSchema,
    saveAs: z.boolean(),
  }),
  z.strictObject({
    kind: z.literal("work"),
    key: z.string().min(1),
    revision: z.number().int().nonnegative(),
  }),
  z.strictObject({
    kind: z.literal("document-sync"),
    id: z.uuid(),
    document: Agent.documentKeySchema,
  }),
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
const isActionReceipt = and(
  eq(hostFact.kind, "receipt"),
  or(
    eq(factBodyKind, "action"),
    sql`json_extract(${hostFact.payloadJson}, '$.receipt') IS NOT NULL`,
  ),
);

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const CORE_RECEIPT_FALLBACK_UUID = "00000000-0000-4000-8000-000000000000";

const decodeReceiptPayload = (row: typeof hostFact.$inferSelect, payload: unknown) => {
  const envelope =
    typeof payload === "object" &&
    payload !== null &&
    "body" in payload &&
    typeof payload.body === "object" &&
    payload.body !== null &&
    (payload.body as { readonly kind?: unknown }).kind === "action" &&
    "value" in payload.body
      ? {
          ...payload,
          body: {
            ...payload.body,
            value: Agent.normalizePersistedReceipt(
              (payload.body as { readonly value: unknown }).value,
            ),
          },
        }
      : payload;
  const legacy = persistedReceiptSchema.safeParse(envelope);
  if (legacy.success) return { kind: "receipt", receipt: projectReceipt(legacy.data) };
  if (
    typeof payload === "object" &&
    payload !== null &&
    "receipt" in payload &&
    typeof (payload as { id?: unknown }).id === "string"
  ) {
    const raw = payload as { readonly id: string; readonly receipt: unknown };
    const value = Agent.normalizePersistedReceipt(
      raw.receipt && typeof raw.receipt === "object" && "claims" in raw.receipt
        ? (({ claims: _claims, ...rest }) => rest)(raw.receipt as Record<string, unknown>)
        : raw.receipt,
    );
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

type AuthoredEvent = Extract<
  HostEvent,
  { kind: "document-lifecycle" | "document-saved" | "reading" }
>;

export class HostFacts {
  private readonly open: () => PeDb;
  private readonly now: () => number;
  private readonly onCommitted?: (
    entries: ReadonlyArray<{ readonly dep: Agent.FeedDep; readonly seq: number }>,
  ) => void;
  private readonly retention: {
    readonly retainFacts?: number;
    readonly page?: number;
  };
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
    open: () => PeDb,
    now: () => number,
    onCommitted?: (
      entries: ReadonlyArray<{ readonly dep: Agent.FeedDep; readonly seq: number }>,
    ) => void,
    retention: {
      readonly retainFacts?: number;
      readonly page?: number;
    } = {},
    start = lastSeq(open().db),
  ) {
    this.open = open;
    this.now = now;
    this.onCommitted = onCommitted;
    this.retention = retention;

    this.delivered = start;
  }

  private get handle(): PeDb {
    return this.open();
  }

  get last(): number {
    return lastSeq(this.handle.db);
  }

  lastDocumentKey(lifetime: string) {
    const row = this.handle.raw
      .prepare("SELECT document_key FROM document_lineage WHERE lineage_id = ? LIMIT 1")
      .get(`lifetime:${lifetime}`) as { document_key: Agent.DocumentKey | null } | undefined;
    return row ? row.document_key : undefined;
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

  appendAll(events: readonly AuthoredEvent[], observedMs = this.now()): Promise<void> {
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
              createdMs: observedMs,
            })
            .returning({ seq: hostFact.seq })
            .get();
          if (event.kind === "document-lifecycle") {
            const sqlUpsert =
              "INSERT INTO document_lineage (lineage_id, landed_ms, settled_ms, kind, document_key, payload_json) VALUES (?, ?, ?, 'lifetime', ?, ?) ON CONFLICT(lineage_id) DO UPDATE SET landed_ms=excluded.landed_ms, settled_ms=excluded.settled_ms, kind=excluded.kind, document_key=excluded.document_key, payload_json=excluded.payload_json";
            this.handle.raw
              .prepare(sqlUpsert)
              .run(
                `lifetime:${event.lifetime}`,
                observedMs,
                observedMs,
                event.next,
                JSON.stringify(event),
              );
          }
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

  read(after: number, match?: (entry: HostFactEntry) => boolean) {
    const { db } = this.handle;
    const retainFacts = this.retention.retainFacts ?? RETAIN_FACTS;
    const nonReceipts = db
      .select()
      .from(hostFact)
      .where(and(gt(hostFact.seq, after), sql`${hostFact.kind} <> 'receipt'`))
      .orderBy(desc(hostFact.seq))
      .limit(retainFacts + 1)
      .all();
    const receipts = db
      .select()
      .from(hostFact)
      .where(and(gt(hostFact.seq, after), eq(hostFact.kind, "receipt")))
      .orderBy(desc(hostFact.seq))
      .limit(retainFacts + 1)
      .all();
    const gap =
      after < this.floor - 1 ||
      after > this.last ||
      nonReceipts.length > retainFacts ||
      receipts.length > retainFacts;
    const rows = [...nonReceipts.slice(0, retainFacts), ...receipts.slice(0, retainFacts)].sort(
      (a, b) => a.seq - b.seq,
    );
    const entries = rows.flatMap((row) => {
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
            const cutoff = Math.min(lastSeq(tx) - retainFacts, this.delivered);
            const receiptCutoff = Math.min(
              tx
                .select({ seq: hostFact.seq })
                .from(hostFact)
                .where(isActionReceipt)
                .orderBy(desc(hostFact.seq))
                .limit(1)
                .offset(retainFacts)
                .get()?.seq ?? 0,
              this.delivered,
            );
            const prunable = [
              ...(cutoff > 0
                ? [and(lte(hostFact.seq, cutoff), sql`${hostFact.kind} <> 'receipt'`)]
                : []),
              ...(receiptCutoff > 0
                ? [and(lte(hostFact.seq, receiptCutoff), isActionReceipt)]
                : []),
            ];
            if (!prunable.length) return 0;
            const stale = tx
              .select({ seq: hostFact.seq })
              .from(hostFact)
              .where(or(...prunable))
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
