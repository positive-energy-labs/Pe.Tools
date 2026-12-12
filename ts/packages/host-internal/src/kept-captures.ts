import { and, desc, eq } from "drizzle-orm";
import { Cause, Effect, Exit, Stream, type Scope } from "effect";
import type { z } from "zod";
import type { DocumentKey } from "@pe/host-contracts/agent";
import type { StateDirectory } from "@pe/host-contracts/storage-types";
import { sha256Hex, type CasStore } from "./cas/index.ts";
import { blob, reading } from "./sqlite/cache-db.schema.ts";
import type { OpenedSqliteDatabase } from "./sqlite/open.ts";

/** Structural subset of `@pe/host-core` `FleetEvent` used to invalidate tracked captures. */
export type CaptureInvalidationEvent =
  | {
      readonly type: "roster";
      readonly roster: {
        readonly documents: ReadonlyArray<{ readonly act: { readonly key: DocumentKey } }>;
      };
    }
  | {
      readonly type: "document-changed";
      readonly document: { readonly act: { readonly key: DocumentKey } };
    }
  | { readonly type: "session-ended"; readonly sessionId: string };

type Kept = { readonly id: string };

/** What one document's capture of a kind is doing now. A failure names the capture it replaced. */
export type CaptureStatus =
  | { kind: "empty"; target: DocumentKey }
  | { kind: "reading"; target: DocumentKey; previousId?: string }
  | { kind: "ready"; target: DocumentKey; captureId: string }
  | { kind: "failed"; target: DocumentKey; error: string; previousId?: string };

const previousOf = (state: CaptureStatus) =>
  state.kind === "ready"
    ? { previousId: state.captureId }
    : state.kind !== "empty" && state.previousId
      ? { previousId: state.previousId }
      : {};

const keyOf = (target: DocumentKey) => target;

const enoent = (label: string) =>
  Object.assign(Error(`ENOENT: no readable capture '${label}'`), { code: "ENOENT" });

/** One kind's live state. It holds ids only, so it is the same for every kind. */
class Live {
  readonly changed: () => void;
  readonly states = new Map<string, CaptureStatus>();
  readonly generations = new Map<string, number>();
  readonly refreshing = new Map<string, number>();
  readonly memory = new Map<string, string>();
  constructor(changed: () => void) {
    this.changed = changed;
  }
  clear() {
    this.states.clear();
    this.generations.clear();
    this.refreshing.clear();
    this.memory.clear();
  }
  invalidate(target: DocumentKey) {
    const key = keyOf(target);
    const state = this.states.get(key) ?? { kind: "empty", target };
    this.generations.set(key, (this.generations.get(key) ?? 0) + 1);
    this.states.set(key, {
      kind: "failed",
      target,
      error: "The document changed after this capture was read.",
      ...previousOf(state),
    });
    this.changed();
  }
}

/**
 * One declared capture kind backed by Drizzle `cache.db` + `CasStore` (zero flat-file fallback,
 * zero raw `.prepare()`). Retained while `products/rooms/host/src/takeoffs.ts` migrates onto
 * `@pe/host-core/cache` `HeavyReadCache`.
 */
export class KeptCaptures<T extends Kept> {
  private readonly kind: string;
  private readonly schema: z.ZodType<T>;
  private readonly live: Live;
  private readonly db?: OpenedSqliteDatabase;
  private readonly cas?: CasStore;
  constructor(
    _storage: StateDirectory,
    kind: string,
    schema: z.ZodType<T>,
    live: Live,
    db?: OpenedSqliteDatabase,
    cas?: CasStore,
  ) {
    this.kind = kind;
    this.schema = schema;
    this.live = live;
    this.db = db;
    this.cas = cas;
  }
  private get readingKind() {
    return `kept:${this.kind}`;
  }
  status(target: DocumentKey): CaptureStatus {
    return this.live.states.get(keyOf(target)) ?? { kind: "empty", target };
  }

  readonly refresh = Effect.fn("KeptCaptures.refresh")(function* <A, E, R, E2, R2>(
    this: KeptCaptures<T>,
    target: DocumentKey,
    collect: Effect.Effect<A & { readonly capture: Omit<T, "id"> }, E, R>,
    current: Effect.Effect<boolean, E2, R2>,
  ) {
    const keepCapture = (value: Omit<T, "id">) => this.keep(value);
    const live = this.live;
    const { states, generations, refreshing } = live;
    const key = keyOf(target);
    const generation = generations.get(key) ?? 0;
    const fenced = () => (generations.get(key) ?? 0) !== generation;
    const previous = previousOf(this.status(target));
    refreshing.set(key, (refreshing.get(key) ?? 0) + 1);
    states.set(key, { kind: "reading", target, ...previous });
    const assertCurrent = Effect.gen(function* () {
      if (fenced() || !(yield* current))
        return yield* Effect.fail(
          new Error("Snapshot target or generation changed before publication."),
        );
    });
    return yield* Effect.gen(function* () {
      const result = yield* collect;
      yield* assertCurrent;
      const capture = yield* Effect.try({
        try: () => keepCapture(result.capture),
        catch: (error) => error,
      });
      yield* assertCurrent;
      states.set(key, { kind: "ready", target, captureId: capture.id });
      return { result, capture };
    }).pipe(
      Effect.onExit((exit) =>
        Effect.sync(() => {
          const left = (refreshing.get(key) ?? 1) - 1;
          if (left) refreshing.set(key, left);
          else refreshing.delete(key);
          live.changed();
          if (Exit.isSuccess(exit) || left || fenced()) return;
          const error = Cause.hasInterrupts(exit.cause)
            ? Error("Snapshot read was cancelled.")
            : Cause.squash(exit.cause);
          states.set(key, {
            kind: "failed",
            target,
            error:
              typeof error === "object" && error !== null && "message" in error
                ? String(error.message)
                : String(error),
            ...previous,
          });
        }),
      ),
    );
  });

  async saved(id: string): Promise<T> {
    if (!/^[a-f0-9]{64}$/.test(id)) throw Error("A capture id is 64 hex characters");
    const { text } = await this.savedText(id);
    let parsedJson: unknown;
    try {
      parsedJson = JSON.parse(text);
    } catch {
      throw enoent(`${this.kind}/${id}`);
    }
    const parsed = this.schema.safeParse(parsedJson);
    if (!parsed.success) throw enoent(`${this.kind}/${id}`);
    return parsed.data;
  }

  async savedText(id: string): Promise<{ path: string; text: string }> {
    if (!/^[a-f0-9]{64}$/.test(id)) throw Error("A capture id is 64 hex characters");
    if (this.db && this.cas) {
      const row = this.db.db
        .select({ blobSha: reading.blobSha })
        .from(reading)
        .where(and(eq(reading.id, `${this.readingKind}:${id}`), eq(reading.kind, this.readingKind)))
        .limit(1)
        .get();
      if (!row?.blobSha) throw enoent(`${this.kind}/${id}`);
      const bytes = this.cas.getBytes(row.blobSha);
      if (!bytes) throw enoent(`${this.kind}/${id}`);
      return { path: this.cas.pathOf(row.blobSha), text: bytes.toString("utf8") };
    }
    const mem = this.live.memory.get(id);
    if (mem === undefined) throw enoent(`${this.kind}/${id}`);
    return { path: `memory:${this.kind}/${id}`, text: mem };
  }

  async list(): Promise<T[]> {
    if (this.db && this.cas) {
      const rows = this.db.db
        .select({ blobSha: reading.blobSha })
        .from(reading)
        .where(eq(reading.kind, this.readingKind))
        .orderBy(desc(reading.completedAt))
        .all();
      const out: T[] = [];
      for (const row of rows) {
        if (!row.blobSha) continue;
        const bytes = this.cas.getBytes(row.blobSha);
        if (!bytes) continue;
        try {
          const parsed = this.schema.safeParse(JSON.parse(bytes.toString("utf8")));
          if (parsed.success) out.push(parsed.data);
        } catch {
          // Skip corrupt cache entries cleanly.
        }
      }
      return out;
    }
    const out: T[] = [];
    for (const raw of this.live.memory.values()) {
      try {
        const parsed = this.schema.safeParse(JSON.parse(raw));
        if (parsed.success) out.push(parsed.data);
      } catch {
        // Skip invalid entries.
      }
    }
    return out;
  }

  private keep(value: Omit<T, "id">): T {
    const id = sha256Hex(Buffer.from(JSON.stringify(value), "utf8"));
    const capture = this.schema.parse({ id, ...value });
    const serialized = JSON.stringify(capture);
    if (this.db && this.cas) {
      const payload = Buffer.from(serialized, "utf8");
      const put = this.cas.putBytes(payload);
      const stamp = new Date().toISOString();
      const nowMs = Date.now();
      this.db.db.transaction(
        (tx) => {
          tx.insert(blob)
            .values({
              sha256: put.sha256,
              kind: "capture",
              sizeBytes: put.sizeBytes,
              createdMs: nowMs,
              lastSeenMs: nowMs,
            })
            .onConflictDoUpdate({ target: blob.sha256, set: { lastSeenMs: nowMs } })
            .returning({ sha256: blob.sha256 })
            .all();
          tx.insert(reading)
            .values({
              id: `${this.readingKind}:${id}`,
              kind: this.readingKind,
              scopeKey: this.kind,
              blobSha: put.sha256,
              state: "ready",
              capturedAt: stamp,
              completedAt: stamp,
              metadataJson: "{}",
            })
            .onConflictDoUpdate({
              target: reading.id,
              set: { blobSha: put.sha256, completedAt: stamp },
            })
            .returning({ id: reading.id })
            .all();
        },
        { behavior: "immediate" },
      );
      return capture;
    }
    this.live.memory.set(id, serialized);
    return capture;
  }
}

/** Every declared kind of one store, each with one live state for the store's life. */
export class CaptureKinds {
  private readonly kinds = new Map<string, Live>();
  private readonly storage: StateDirectory;
  private readonly db?: OpenedSqliteDatabase;
  private readonly cas?: CasStore;
  private readonly changed: () => void;
  constructor(
    storage: StateDirectory,
    db?: OpenedSqliteDatabase,
    cas?: CasStore,
    changed: () => void = () => {},
  ) {
    this.storage = storage;
    this.db = db;
    this.cas = cas;
    this.changed = changed;
  }
  of<T extends Kept>(kind: string, schema: z.ZodType<T>): KeptCaptures<T> {
    const live = this.kinds.get(kind) ?? new Live(this.changed);
    this.kinds.set(kind, live);
    return new KeptCaptures(this.storage, kind, schema, live, this.db, this.cas);
  }
  clear() {
    for (const live of this.kinds.values()) live.clear();
  }
  invalidate(target?: DocumentKey) {
    for (const live of this.kinds.values()) {
      for (const { target: tracked } of live.states.values()) {
        if (target === undefined || tracked === target) live.invalidate(tracked);
      }
    }
  }
  applyEvent(event: CaptureInvalidationEvent) {
    if (event.type === "document-changed") {
      this.invalidate(event.document.act.key);
      return;
    }
    if (event.type === "session-ended") {
      this.invalidate();
      return;
    }
    const openKeys = new Set(event.roster.documents.map((doc) => doc.act.key));
    for (const live of this.kinds.values()) {
      for (const { target } of live.states.values()) {
        if (!openKeys.has(target)) live.invalidate(target);
      }
    }
  }
  follow(events: Stream.Stream<CaptureInvalidationEvent>): Effect.Effect<void, never, Scope.Scope> {
    return Effect.forkScoped(
      Stream.runForEach(events, (event) => Effect.sync(() => this.applyEvent(event))),
    ).pipe(Effect.asVoid);
  }
}

export const captured = <K extends string, T extends Kept>(
  store: { readonly kept: CaptureKinds },
  product: { readonly captures: Readonly<Record<K, z.ZodType<T>>> },
  kind: NoInfer<K>,
) => store.kept.of(kind, product.captures[kind]);
