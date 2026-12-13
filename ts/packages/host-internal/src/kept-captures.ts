import { and, eq } from "drizzle-orm";
import { Cause, Effect, Exit, References } from "effect";
import type { z } from "zod";
import { sameOpenFence, type DocumentKey } from "@pe/host-contracts/agent";
import {
  documentFreshnessVersion,
  Refused,
  type FleetDocument,
  type ObservedOpening,
  type RevitFleet,
} from "@pe/host-core";
import type { AuthorityDb, BlobStore } from "@pe/host-core/ports";
import { sha256Hex, type CasStore } from "./cas/index.ts";
import { kv } from "./sqlite/schema-meta.ts";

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

type Live = Map<DocumentKey, { opening: ObservedOpening; state: CaptureStatus }>;

const captureRefusal = (documents: readonly FleetDocument[], opening: ObservedOpening) => {
  const rows = documents.filter((row) => row.act.key === opening.key);
  const doc = rows[0];
  if (!doc || rows.length !== 1 || !sameOpenFence(doc.act.fence, opening.fence))
    return new Refused({
      problem: "stale-fence",
      status: 409,
      message: "The snapshot document opening changed before the capture could be kept.",
    });
  if (documentFreshnessVersion(doc) !== opening.version)
    return new Refused({
      problem: "read.refresh-needed",
      status: 409,
      message: "The document changed after this capture was read.",
    });
};

type CaptureStorage = {
  roster: RevitFleet["Service"]["roster"];
  db: AuthorityDb["Service"];
  blobs: Pick<BlobStore["Service"], "put"> & Pick<CasStore, "getBytes" | "pathOf">;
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
  async status(target: DocumentKey): Promise<CaptureStatus> {
    return this.storage.run(
      this.storage.roster.pipe(
        Effect.map(({ documents }): CaptureStatus => {
          const row = this.live.get(target);
          if (!row) return { kind: "empty", target };
          const refusal = captureRefusal(documents, row.opening);
          if (!refusal) return row.state;
          return {
            kind: "failed",
            target,
            error: refusal.message,
            ...previousOf(row.state),
          };
        }),
      ),
    );
  }

  readonly acquire = Effect.fn("KeptCaptures.acquire")(function* <E, R>(
    this: KeptCaptures<T>,
    opening: ObservedOpening,
    collect: Effect.Effect<unknown, E, R>,
  ) {
    const { schema, namespace, live } = this;
    const { blobs, db } = this.storage;
    const target = opening.key;
    const assertCurrent = this.storage.roster.pipe(
      Effect.flatMap(({ documents }) => {
        const refusal = captureRefusal(documents, opening);
        return refusal ? Effect.fail(refusal) : Effect.void;
      }),
    );
    yield* assertCurrent;
    const previous = live.get(target)?.state;
    const pending = {
      opening,
      state: { kind: "reading" as const, target, ...(previous && previousOf(previous)) },
    };
    live.set(target, pending);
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
      const stored = yield* blobs.put(Buffer.from(JSON.stringify(capture)), true);
      // Desktop Fleet reads and AuthorityDb transactions are synchronous. Keep the final
      // version check and index commit in one turn, after the asynchronous blob write.
      yield* assertCurrent.pipe(
        Effect.andThen(
          db.tx("kept.save", (tx) => {
            tx.insert(kv)
              .values({ ns: namespace, key: capture.id, value: stored.sha256 })
              .onConflictDoNothing()
              .run();
          }),
        ),
        Effect.tap(() =>
          Effect.sync(() =>
            live.set(target, { opening, state: { kind: "ready", target, captureId: capture.id } }),
          ),
        ),
        Effect.provideService(References.PreventSchedulerYield, true),
      );
      return capture;
    }).pipe(
      Effect.onExit((exit) =>
        Effect.sync(() => {
          if (Exit.isSuccess(exit) || live.get(target) !== pending) return;
          const error = Cause.hasInterrupts(exit.cause)
            ? Error("Snapshot read was cancelled.")
            : Cause.squash(exit.cause);
          live.set(target, {
            opening,
            state: {
              kind: "failed",
              target,
              error:
                typeof error === "object" && error !== null && "message" in error
                  ? String(error.message)
                  : String(error),
              ...previousOf(pending.state),
            },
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
    const bytes = row && this.storage.blobs.getBytes(row.sha);
    if (!row || !bytes) throw enoent(`${this.kind}/${id}`);
    return { path: this.storage.blobs.pathOf(row.sha), text: bytes.toString("utf8") };
  }

  async list(): Promise<T[]> {
    const rows = await this.storage.run(
      this.storage.db.read((db) =>
        db.select({ sha: kv.value }).from(kv).where(eq(kv.ns, this.namespace)).all(),
      ),
    );
    return rows.flatMap(({ sha }) => {
      const bytes = this.storage.blobs.getBytes(sha);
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
    const live = this.kinds.get(kind) ?? new Map();
    this.kinds.set(kind, live);
    return new KeptCaptures(kind, schema, live, this.storage);
  }
}
