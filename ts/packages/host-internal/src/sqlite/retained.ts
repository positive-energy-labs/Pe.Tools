import { eq, inArray, sql } from "drizzle-orm";
import { randomUUID } from "node:crypto";
import { BridgeWireCodes } from "@pe/host-contracts/pe-revit-contract";
import { Effect, Predicate } from "effect";
import { z } from "zod";
import {
  canonicalRouteInput,
  documentKeySchema,
  type DocumentActTarget,
  type DocumentKey,
  type RetainedReadingEnvelope,
} from "@pe/host-contracts/agent";
import type { ProductDeclaration } from "@pe/host-contracts/agent/product";
import { BridgeError, staleBy, type HostBridgeEvent, type RevitBridge } from "../bridge.ts";
import { BridgeError as DispatchBridgeError } from "../dispatch.ts";
import type { HostInputLane, TakingObserver } from "../input-recording.ts";
import { HostNativeRead, type NativeReadInput } from "../native-read.ts";
import { InvalidRead } from "../read-errors.ts";
import type { DoorFailure } from "../request-contracts.d.ts";
import { reading, readingElement } from "./cache-db.schema.ts";
import { openCacheDbSync } from "./cache-db.ts";
import type { OpenedSqliteDatabase } from "./open.ts";

/** The child read set every retained acquisition runs in. */
export const RETAINED_FRAME = "reading.retained";
/** Whether a retained answer came from a body another reader acquired. */
export const RETAINED_REUSED_HEADER = "x-pe-reading-reused";

const requestSchema = z.looseObject({ kind: z.string() });
export type RetainedRequest = Readonly<z.output<typeof requestSchema>>;
const documentScope = z.looseObject({ target: documentKeySchema });
const sessionScope = z.looseObject({ session: z.string() });

type Declared = {
  readonly product: string;
  readonly kind: string;
  readonly input: z.ZodType;
  readonly scope: "document" | "session";
  readonly calls: readonly string[];
  readonly fixes: Readonly<Record<string, Readonly<Record<string, unknown>> | undefined>>;
};

const kinds = new Map<string, Declared>();
const calls = new Map<string, Declared>();

export function declareRetained(product: ProductDeclaration) {
  for (const { handle, load } of Object.values(product.readings)) {
    if (!load?.resource) continue;
    const input = handle.input;
    const literal = input instanceof z.ZodObject ? input.shape.kind : undefined;
    const kind = literal instanceof z.ZodLiteral ? literal.value : undefined;
    if (typeof kind !== "string" || !load.scope) {
      throw Error(`Retained reading ${handle.key} needs a literal kind and a declared scope`);
    }
    const declared: Declared = {
      product: product.id,
      kind,
      input,
      scope: load.scope,
      calls: Object.keys(load.calls ?? {}),
      fixes: load.fixes ?? {},
    };
    for (const [key, table] of [
      [kind, kinds] as const,
      ...declared.calls.map((call) => [call, calls] as const),
    ]) {
      if (table.has(key)) throw Error(`Retained reading ${key} is declared twice`);
      table.set(key, declared);
    }
  }
}

const refused = (message: string, problem = "read.retained") =>
  new InvalidRead({ message, status: 409, problem });
const kindOf = (raw: unknown) =>
  kinds.get(raw && typeof raw === "object" && "kind" in raw ? String(raw.kind) : "");
const declaredFor = (request: RetainedRequest) => {
  const declared = kinds.get(request.kind);
  if (!declared) throw refused("Request names no retained reading", "read.contract");
  return declared;
};

export const retainedRequest = (raw: unknown): RetainedRequest | undefined =>
  requestSchema.safeParse(kindOf(raw)?.input.safeParse(raw).data).data;

export const retainedReadingOf = (key: string): Pick<Declared, "scope" | "product"> | undefined =>
  calls.get(key);

const retainedSubject = (raw: RetainedRequest): RetainedRequest =>
  requestSchema.parse(declaredFor(raw).input.parse(raw));

/** What a retained reading is about: one open document, or one Revit session. Never both, never neither. */
export type RetainedScope =
  | { readonly kind: "document"; readonly document: DocumentKey }
  | { readonly kind: "session"; readonly session: string };
export const retainedScope = (request: RetainedRequest): RetainedScope =>
  declaredFor(request).scope === "session"
    ? { kind: "session", session: sessionScope.parse(request).session }
    : { kind: "document", document: documentScope.parse(request).target };
/** The `{target, session}` pair a retained envelope still carries on the wire. */
const envelopeScope = (scope: RetainedScope) =>
  scope.kind === "document"
    ? { target: scope.document, session: null }
    : { target: null, session: scope.session };

export const canonicalRetained = (request: RetainedRequest, session: string): RetainedRequest =>
  retainedScope(request).kind === "document" ? request : { ...request, session };

const sameCanon = (a: unknown, b: unknown) => canonicalRouteInput(a) === canonicalRouteInput(b);

export function retainedNative(request: RetainedRequest): NativeReadInput {
  const declared = declaredFor(request);
  const scope = retainedScope(request);
  const { kind: _, [declared.scope === "session" ? "session" : "target"]: __, ...input } = request;
  const fixed = (key: string) => Object.entries(declared.fixes[key] ?? {});
  const key =
    declared.calls.find(
      (k) => fixed(k).length && fixed(k).every(([name, value]) => sameCanon(input[name], value)),
    ) ?? declared.calls.find((k) => !fixed(k).length);
  if (!key) throw refused("Retained reading declares no native call for this request");
  return {
    key,
    input,
    scope:
      scope.kind === "document"
        ? { documentKey: scope.document }
        : { bridgeSessionId: scope.session },
  };
}

export function retainedCallSubject(input: NativeReadInput): RetainedRequest {
  const declared = calls.get(input.key);
  if (!declared) throw refused("Operation has no retained subject", "read.contract");
  const session = input.scope.bridgeSessionId;
  const target = input.scope.documentKey;
  if (declared.scope === "session" ? !session : !target) {
    throw refused(
      declared.scope === "session"
        ? "Retained read needs an exact canonical session"
        : "Retained read needs a document key",
      "read.target",
    );
  }
  return retainedSubject({
    ...(input.input && typeof input.input === "object" ? input.input : {}),
    kind: declared.kind,
    ...declared.fixes[input.key],
    ...(declared.scope === "session" ? { session } : { target }),
  });
}

export type NativeResult = Effect.Success<ReturnType<RevitBridge["Service"]["invoke"]>>;
type RetainedTarget = NativeResult["target"];

export type RetainedBody = {
  json: string;
  version: string;
  nativeRequestId: string;
  target: RetainedTarget;
  ranOn: DocumentActTarget | null;
  nativeTakingId?: string;
};

export type RetainedReadOptions = {
  version?: string;
  refresh?: string;
  namedSession?: string;
  source?: {
    readonly revision?: string;
    readonly beforeReady?: (body: RetainedBody) => Effect.Effect<void, DoorFailure>;
  };
};

type Entry = {
  key: string;
  request: RetainedRequest;
  envelope: RetainedReadingEnvelope;
  listeners: Set<(value: RetainedReadingEnvelope) => void>;
  body?: RetainedBody;
  bytes: number;
  used: number;
  readers: number;
};

export const isRetainedReadFailure = (error: DoorFailure): error is InvalidRead =>
  error._tag === "InvalidRequest" && error.status === 409 && error.problem === "read.retained";

const retainedFailure = (error: unknown) =>
  new InvalidRead({
    message: error instanceof Error || error instanceof BridgeError ? error.message : String(error),
    status: error instanceof BridgeError ? error.statusCode : 409,
    problem: "read.retained",
  });

/**
 * Retained reading cache indexed in `cache.db` (`reading` + `reading_element` tables).
 * Supports subject/byte bounds, bridge invalidation, and element-level invalidation.
 */
export class RetainedReadings {
  private readonly entries = new Map<string, Entry>();
  private readonly db: OpenedSqliteDatabase;
  private readonly ownsDb: boolean;
  private bytes = 0;

  private readonly limits: { entries: number; bytes: number; idleMs: number };
  constructor(
    limits: { entries: number; bytes: number; idleMs: number } = {
      entries: 16,
      bytes: 256 * 1024 * 1024,
      idleMs: 900_000,
    },
    db?: OpenedSqliteDatabase,
  ) {
    this.limits = limits;
    this.db = db ?? openCacheDbSync(":memory:");
    this.ownsDb = db === undefined;
  }

  close(): void {
    if (this.ownsDb) this.db.close();
  }

  private syncRow(entry: Entry, touchedUniqueIds?: readonly string[]): void {
    if (this.db.isClosed) return;
    const scope = retainedScope(entry.request);
    const stamp = new Date(entry.used).toISOString();
    const rowId = `retained:${entry.key}`;
    this.db.db.transaction(
      (tx) => {
        const set = {
          state: entry.envelope.state,
          completedAt: stamp,
          metadataJson: JSON.stringify({
            revision: entry.envelope.revision,
            version: entry.envelope.version,
            bytes: entry.bytes,
          }),
        };
        tx.insert(reading)
          .values({
            id: rowId,
            kind: "retained",
            scopeKey: scope.kind === "document" ? scope.document : scope.session,
            documentKey: scope.kind === "document" ? scope.document : null,
            capturedAt: stamp,
            ...set,
          })
          .onConflictDoUpdate({ target: reading.id, set })
          .run();
        if (!touchedUniqueIds) return;
        tx.delete(readingElement).where(eq(readingElement.readingId, rowId)).run();
        for (const uniqueId of touchedUniqueIds)
          tx.insert(readingElement)
            .values({ readingId: rowId, uniqueId })
            .onConflictDoNothing()
            .run();
      },
      { behavior: "immediate" },
    );
  }

  private removeRow(key: string): void {
    if (this.db.isClosed) return;
    this.db.db
      .delete(reading)
      .where(eq(reading.id, `retained:${key}`))
      .run();
  }

  private entry(raw: RetainedRequest, namedSession?: string): Entry {
    const request = retainedSubject(raw);
    const key =
      namedSession === undefined
        ? canonicalRouteInput(request)
        : canonicalRouteInput([request, namedSession]);
    const existing = this.entries.get(key);
    if (existing) {
      existing.used = Date.now();
      return existing;
    }
    for (const [k, e] of this.entries) {
      if (!e.listeners.size && !e.readers && Date.now() - e.used > this.limits.idleMs) {
        this.drop(k, e);
      }
    }
    while (this.entries.size >= this.limits.entries) {
      if (!this.evict()) {
        throw refused("Shared reading capacity is occupied; retry after a reader leaves");
      }
    }
    const entry: Entry = {
      key,
      request,
      envelope: {
        revision: randomUUID(),
        version: null,
        state: "idle",
        ...envelopeScope(retainedScope(request)),
      },
      listeners: new Set(),
      bytes: 0,
      used: Date.now(),
      readers: 0,
    };
    this.entries.set(key, entry);
    this.syncRow(entry);
    return entry;
  }

  private drop(key: string, entry: Entry) {
    this.bytes -= entry.bytes;
    this.entries.delete(key);
    this.removeRow(key);
  }

  private evict(except?: Entry): boolean {
    const candidate = [...this.entries]
      .filter(([, entry]) => entry !== except && !entry.readers && !entry.listeners.size)
      .sort((a, b) => a[1].used - b[1].used)[0];
    if (!candidate) return false;
    this.drop(...candidate);
    return true;
  }

  private publish(entry: Entry) {
    this.syncRow(entry);
    for (const listener of entry.listeners) listener(entry.envelope);
  }

  private invalidate(entry: Entry, state: "stale" | "closed" | "failed" = "stale", error?: string) {
    this.bytes -= entry.bytes;
    entry.bytes = 0;
    entry.body = undefined;
    entry.envelope = {
      revision: randomUUID(),
      version: null,
      state,
      ...envelopeScope(retainedScope(entry.request)),
      ...(error ? { error } : {}),
    };
    this.publish(entry);
  }

  /** Element-granular invalidation via `cache.db.reading_element`. */
  invalidateByUniqueIds(uniqueIds: readonly string[]): number {
    if (uniqueIds.length === 0 || this.db.isClosed) return 0;
    // A JSON array keeps the bind count constant for large native change notifications.
    const rows = this.db.db
      .selectDistinct({ readingId: readingElement.readingId })
      .from(readingElement)
      .where(
        inArray(
          readingElement.uniqueId,
          sql`(SELECT value FROM json_each(${JSON.stringify(uniqueIds)}))`,
        ),
      )
      .all();
    let count = 0;
    for (const row of rows) {
      const key = row.readingId.startsWith("retained:") ? row.readingId.slice(9) : row.readingId;
      const entry = this.entries.get(key);
      if (entry) {
        this.invalidate(entry, "stale");
        count++;
      }
    }
    return count;
  }

  observe(
    request: RetainedRequest,
    listener: (value: RetainedReadingEnvelope) => void,
  ): () => void {
    const entry = this.entry(request);
    entry.listeners.add(listener);
    listener(entry.envelope);
    return () => {
      entry.listeners.delete(listener);
      entry.used = Date.now();
    };
  }

  refresh(target: { session?: string; key: DocumentKey }): void {
    for (const entry of this.entries.values()) {
      const scope = retainedScope(entry.request);
      if (
        scope.kind === "document" ? scope.document === target.key : scope.session === target.session
      ) {
        this.invalidate(entry);
      }
    }
  }

  changed(event: HostBridgeEvent): void {
    const stale = staleBy(event);
    for (const entry of this.entries.values()) {
      const scope = retainedScope(entry.request);
      const why = stale(
        scope.kind === "document" ? { key: scope.document } : { session: scope.session },
      );
      if (why === "disconnected") {
        this.invalidate(
          entry,
          "failed",
          "Revit bridge disconnected; reconnect before reading again",
        );
      } else if (why === "closed") {
        this.invalidate(entry, "closed", "The exact open document closed");
      } else if (why) {
        this.invalidate(entry);
      }
    }
  }

  read = Effect.fn("RetainedReadings.read")(function* <E, R>(
    this: RetainedReadings,
    request: RetainedRequest,
    acquire: Effect.Effect<
      {
        value: unknown;
        target: RetainedTarget;
        nativeRequestId: string;
        nativeTakingId?: string;
        ranOn?: DocumentActTarget | null;
        elementUniqueIds?: readonly string[];
      },
      E,
      R
    >,
    options: RetainedReadOptions = {},
  ) {
    const entry = yield* Effect.try({
      try: () => this.entry(request, options.namedSession),
      catch: retainedFailure,
    });
    if (options.refresh === entry.envelope.revision) this.invalidate(entry);
    if (options.version) {
      if (entry.body?.version !== options.version) {
        return yield* refused(
          "Retained body version is no longer current; observe the reading again",
        );
      }
      return { ...entry.body, reused: true };
    }
    if (entry.envelope.state === "closed" || entry.envelope.state === "failed") {
      return yield* refused(
        entry.envelope.error ?? "Retained acquisition failed; explicitly refresh to retry",
      );
    }
    if (entry.body) return { ...entry.body, reused: true };

    const revision = entry.envelope.revision;
    entry.readers++;
    entry.envelope = { ...entry.envelope, state: "loading" };
    this.publish(entry);

    return yield* Effect.gen({ self: this }, function* () {
      const result = yield* acquire;
      if (entry.envelope.revision !== revision) {
        return yield* refused("Retained acquisition was invalidated before it completed");
      }
      const scope = retainedScope(request);
      if (
        scope.kind === "document"
          ? result.target.ranOn?.key !== scope.document ||
            (options.namedSession !== undefined && result.target.session !== options.namedSession)
          : result.target.session !== scope.session
      ) {
        return yield* refused("Native response did not confirm the exact requested document");
      }
      const json = JSON.stringify(result.value);
      const bytes = Buffer.byteLength(json, "utf8");
      if (bytes > this.limits.bytes) {
        return yield* refused(
          "Reading exceeds the shared reading byte budget; the body was not clipped",
        );
      }
      const { value: _, elementUniqueIds, ...native } = result;
      const body: RetainedBody = {
        ...native,
        json,
        version: revision,
        ranOn: native.ranOn ?? null,
      };
      yield* options.source?.beforeReady?.(body) ?? Effect.void;
      if (entry.envelope.revision !== revision) {
        return yield* refused("Retained acquisition was invalidated while retaining its basis");
      }
      if (entry.body) return { ...body, reused: false };
      while (this.bytes + bytes > this.limits.bytes) {
        if (!this.evict(entry)) {
          return yield* refused("Shared reading byte budget is occupied; the body was not clipped");
        }
      }
      entry.body = body;
      entry.bytes = bytes;
      this.bytes += bytes;
      entry.envelope = { ...entry.envelope, state: "ready", version: revision };
      if (elementUniqueIds) this.syncRow(entry, elementUniqueIds);
      this.publish(entry);
      return { ...body, reused: false };
    }).pipe(
      Effect.tapError((error) =>
        Effect.sync(() => {
          if (
            !Predicate.isTagged(error, "ReadRetiring") &&
            !(
              error instanceof DispatchBridgeError &&
              error.nativeCode === BridgeWireCodes.QueueUnresponsive
            ) &&
            entry.envelope.revision === revision &&
            !entry.body
          ) {
            entry.envelope = {
              ...entry.envelope,
              state: "failed",
              error: retainedFailure(error).message,
            };
            this.publish(entry);
          }
        }),
      ),
      Effect.ensuring(
        Effect.sync(() => {
          entry.readers--;
          if (
            !entry.readers &&
            entry.envelope.revision === revision &&
            entry.envelope.state === "loading"
          ) {
            entry.envelope = { ...entry.envelope, state: "idle" };
            this.publish(entry);
          }
        }),
      ),
    );
  });

  assertCurrent(request: RetainedRequest, version: string, namedSession?: string): void {
    if (this.entry(request, namedSession).body?.version !== version) {
      throw refused("Retained response was invalidated before publication");
    }
  }
}

const owners = new WeakMap<RevitBridge["Service"], RetainedReadings>();

export function retainedReadings(bridge: RevitBridge["Service"]): RetainedReadings {
  let owner = owners.get(bridge);
  if (!owner) {
    owner = new RetainedReadings();
    bridge.subscribe((event) => owner!.changed(event));
    owners.set(bridge, owner);
  }
  return owner;
}

// --- Retired ADR 0031 Retained Basis Provenance (types retained for Wave 3/4 callers) ---

type NativeReadAnswer = Effect.Success<ReturnType<HostNativeRead["Service"]["read"]>>;

export interface RetainedBodyBasis {
  readonly subject: RetainedRequest;
  readonly version: string;
  readonly nativeRequestId: string;
  readonly target: {
    readonly session: string;
    readonly document: string | null;
    readonly documentKey: DocumentKey | null;
    readonly ranOn: DocumentActTarget | null;
  };
  readonly nativeTakingId: string;
  readonly native: { readonly key: string; readonly args: string; readonly scope: string };
}

export interface RetainedBasisRead {
  readonly recorded?: RetainedBodyBasis;
  readonly refuse: (error: DoorFailure) => Effect.Effect<never, DoorFailure>;
  readonly link: (answer: NativeReadAnswer) => Effect.Effect<string | undefined, DoorFailure>;
  readonly consume: (
    body: RetainedBody,
    admittedTarget: NativeReadAnswer["actualTarget"],
  ) => Effect.Effect<void, DoorFailure>;
}

export interface RetainedBodyBasisSource {
  readonly replaying: boolean;
  readonly observed: TakingObserver;
  readonly prepare: (
    input: NativeReadInput,
    subject: RetainedRequest,
  ) => Effect.Effect<RetainedBasisRead, DoorFailure>;
}

/** ADR 0031 recording-basis provenance is retired; returns `undefined` until callers drop it. */
export function createRetainedBasis(
  _lane: HostInputLane,
  _observed?: TakingObserver,
): RetainedBodyBasisSource | undefined {
  return undefined;
}
