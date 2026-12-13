import { and, eq } from "drizzle-orm";
import { Cause, Effect, Exit, Stream, type Scope } from "effect";
import type { z } from "zod";
import type { DocumentKey } from "@pe/host-contracts/agent";
import type { AuthorityDb } from "@pe/host-core/ports";
import { sha256Hex, type CasStore } from "./cas/index.ts";
import { kv } from "./sqlite/schema-meta.ts";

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

const enoent = (label: string) =>
  Object.assign(Error(`ENOENT: no readable capture '${label}'`), { code: "ENOENT" });

/** One kind's live state. It holds ids only, so it is the same for every kind. */
class Live {
  readonly states = new Map<string, CaptureStatus>();
  readonly generations = new Map<string, number>();
  readonly refreshing = new Map<string, number>();
  invalidate(target: DocumentKey) {
    const state = this.states.get(target) ?? { kind: "empty", target };
    this.generations.set(target, (this.generations.get(target) ?? 0) + 1);
    this.states.set(target, {
      kind: "failed",
      target,
      error: "The document changed after this capture was read.",
      ...previousOf(state),
    });
  }
}

type CaptureStorage = {
  db: AuthorityDb["Service"];
  cas: CasStore;
  run: <A, E>(effect: Effect.Effect<A, E>) => Promise<A>;
};

/** Saved captures have durable CAS bytes and an id in pe.db, independent of cache.db eviction. */
export class KeptCaptures<T extends Kept> {
  private readonly kind: string;
  private readonly schema: z.ZodType<T>;
  private readonly live: Live;
  private readonly storage: CaptureStorage;
  constructor(kind: string, schema: z.ZodType<T>, live: Live, storage: CaptureStorage) {
    this.kind = kind;
    this.schema = schema;
    this.live = live;
    this.storage = storage;
  }
  private get namespace() {
    return `kept:${this.kind}`;
  }
  status(target: DocumentKey): CaptureStatus {
    return this.live.states.get(target) ?? { kind: "empty", target };
  }

  readonly acquire = Effect.fn("KeptCaptures.acquire")(function* <E, R, E2, R2>(
    this: KeptCaptures<T>,
    target: DocumentKey,
    collect: Effect.Effect<unknown, E, R>,
    current: Effect.Effect<boolean, E2, R2>,
  ) {
    const { schema, namespace } = this;
    const { cas, db } = this.storage;
    const { states, generations, refreshing } = this.live;
    const generation = generations.get(target) ?? 0;
    const fenced = () => (generations.get(target) ?? 0) !== generation;
    const previous = previousOf(this.status(target));
    refreshing.set(target, (refreshing.get(target) ?? 0) + 1);
    states.set(target, { kind: "reading", target, ...previous });
    const assertCurrent = Effect.gen(function* () {
      if (fenced() || !(yield* current))
        return yield* Effect.fail(
          new Error("Snapshot target or generation changed before publication."),
        );
    });
    return yield* Effect.gen(function* () {
      const value = yield* collect;
      yield* assertCurrent;
      const capture = yield* Effect.try({
        try: () => {
          if (!value || typeof value !== "object" || Array.isArray(value))
            throw Error("A capture must be an object");
          const id = sha256Hex(Buffer.from(JSON.stringify(value)));
          return schema.parse({ ...value, id });
        },
        catch: (error) => error,
      });
      const stored = yield* Effect.tryPromise({
        try: () => cas.putBytesAsync(Buffer.from(JSON.stringify(capture))),
        catch: (error) => error,
      });
      // The durable blob may already exist. Only index it once the opening and generation still match.
      yield* assertCurrent;
      const saved = yield* db.tx("kept.save", (tx) => {
        if (fenced()) return false;
        tx.insert(kv)
          .values({ ns: namespace, key: capture.id, value: stored.sha256 })
          .onConflictDoNothing()
          .run();
        return true;
      });
      if (!saved)
        return yield* Effect.fail(Error("The document changed before the capture could be kept."));
      if (!fenced()) states.set(target, { kind: "ready", target, captureId: capture.id });
      return capture;
    }).pipe(
      Effect.onExit((exit) =>
        Effect.sync(() => {
          const left = (refreshing.get(target) ?? 1) - 1;
          if (left) refreshing.set(target, left);
          else refreshing.delete(target);
          if (Exit.isSuccess(exit) || left || fenced()) return;
          const error = Cause.hasInterrupts(exit.cause)
            ? Error("Snapshot read was cancelled.")
            : Cause.squash(exit.cause);
          states.set(target, {
            kind: "failed",
            target,
            error:
              typeof error === "object" && error !== null && "message" in error
                ? String(error.message)
                : String(error),
            ...previousOf(this.status(target)),
          });
        }),
      ),
    );
  });

  async saved(id: string): Promise<T> {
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
    const row = await this.storage.run(
      this.storage.db.read((db) =>
        db
          .select({ sha: kv.value })
          .from(kv)
          .where(and(eq(kv.ns, this.namespace), eq(kv.key, id)))
          .get(),
      ),
    );
    const bytes = row && this.storage.cas.getBytes(row.sha);
    if (!row || !bytes) throw enoent(`${this.kind}/${id}`);
    return { path: this.storage.cas.pathOf(row.sha), text: bytes.toString("utf8") };
  }

  async list(): Promise<T[]> {
    const rows = await this.storage.run(
      this.storage.db.read((db) =>
        db.select({ sha: kv.value }).from(kv).where(eq(kv.ns, this.namespace)).all(),
      ),
    );
    return rows.flatMap(({ sha }) => {
      const bytes = this.storage.cas.getBytes(sha);
      if (!bytes) return [];
      try {
        return [this.schema.parse(JSON.parse(bytes.toString("utf8")))];
      } catch {
        return [];
      }
    });
  }
}

/** Every kind shares its document status across the readers of this host. */
export class CaptureKinds {
  private readonly kinds = new Map<string, Live>();
  private readonly storage: CaptureStorage;
  constructor(storage: CaptureStorage) {
    this.storage = storage;
  }
  of<T extends Kept>(kind: string, schema: z.ZodType<T>): KeptCaptures<T> {
    const live = this.kinds.get(kind) ?? new Live();
    this.kinds.set(kind, live);
    return new KeptCaptures(kind, schema, live, this.storage);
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
