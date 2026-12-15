/**
 * The journal's Gate 3 harness, shared by `journal-stop` and `journal-commands`: real `:memory:`
 * SQLite (the desktop pe.db DDL and triggers), the in-memory Revit wire, and a thin wire Fleet
 * over `RevitTransport` (serial slot per session, cancel bypassing it, `GET /op/:id` recovery,
 * evidence = the raw reply bytes put into `BlobStore`). No mocks.
 */
import { eq, sql } from "drizzle-orm";
import type { SQLiteTable } from "drizzle-orm/sqlite-core";
import { Context, Effect, Exit, Layer, Ref, Scope, Semaphore, Stream } from "effect";
import type { Caller, DocumentKey, ExecutionTarget } from "@pe/host-contracts/agent";
import {
  AuthorityDb,
  BlobStore,
  HostContributions,
  RequestIdentity,
  RevitTransport,
  sha256Hex,
  TransportLost,
  writer,
  type AttemptOutcome,
  type RevitSessionRef,
  type StepContribution,
  type Writer,
} from "../src/index.ts";
import {
  ActionJournal,
  FeedDeps,
  HomeRead,
  Refused,
  RevitFleet,
  RevitRead,
  RunRegistry,
  WorkRead,
  WorkRoutes,
  WorkWrite,
  type Command,
  type Dispatched,
  type FleetDocument,
} from "../src/services.ts";
import { revitReadLayer } from "../src/fleet/index.ts";
import { homeReadLayer } from "../src/homes/index.ts";
import { journalLayer, workRoutesLayer } from "../src/journal/index.ts";
import { createInMemoryTestLayer, peDbSchema } from "./in-memory-layer.ts";

const decoder = new TextDecoder();

/* ── A wire Fleet over the in-memory transport ─────────────────────────────────────────────── */

/**
 * `forged`: op keys whose live reply names a hash the BlobStore never received (a lying Fleet).
 * `beforeSend`: a one-shot effect per op key, run as the send starts and before its id is
 * registered, i.e. inside the window between the journal's dispatch stamp and the wire.
 * `wire` records what reached the Fleet: every `dispatch` and `opState` request id, and only the
 * cancels that reached a known id (by contract an unknown id is a no-op).
 */
interface Wire {
  readonly sent: string[];
  readonly reads: string[];
  readonly cancels: string[];
}
const wireFleet = (
  documents: Ref.Ref<ReadonlyArray<FleetDocument>>,
  wire: Wire,
  forged: Set<string>,
  beforeSend: Map<string, Effect.Effect<void>>,
) =>
  Layer.effect(
    RevitFleet,
    Effect.gen(function* () {
      const transport = yield* RevitTransport;
      const blobs = yield* BlobStore;
      const slots = new Map<string, Semaphore.Semaphore>();
      const sessionOf = new Map<string, string>();
      const cancelledBeforeSend = new Set<string>();
      const slot = (session: string) => {
        const existing = slots.get(session);
        if (existing) return existing;
        const made = Semaphore.makeUnsafe(1);
        slots.set(session, made);
        return made;
      };
      const decode = (status: number, body: Uint8Array) =>
        Effect.gen(function* () {
          const reply = JSON.parse(decoder.decode(body)) as {
            verdict: string;
            result?: unknown;
          };
          if (status === 404 || reply.verdict === "refused")
            return {
              outcome: { kind: "refused", message: "Revit never saw this id" },
              ranOn: null,
              evidence: null,
            } satisfies Dispatched;
          if (reply.verdict === "running")
            return {
              outcome: { kind: "unknown", dispatched: true, message: "still running" },
              ranOn: null,
              evidence: null,
            } satisfies Dispatched;
          const evidence = yield* blobs.put(body, true).pipe(Effect.orDie);
          const outcome: AttemptOutcome =
            reply.verdict === "ok"
              ? { kind: "succeeded", result: reply.result ?? null }
              : reply.verdict === "cancelled"
                ? { kind: "cancelled" }
                : { kind: "failed", status: 422, message: "Revit failed the op" };
          return { outcome, ranOn: null, evidence } satisfies Dispatched;
        });
      const lost = (error: TransportLost): Dispatched => ({
        outcome:
          error.sent === "not-sent"
            ? { kind: "refused", message: "never left" }
            : { kind: "unknown", dispatched: true, message: "transport lost after send" },
        ranOn: null,
        evidence: null,
      });
      return RevitFleet.of({
        roster: Effect.gen(function* () {
          const docs = yield* Ref.get(documents);
          // Every document's session is connected, as the real Fleet reports it.
          const ids = [...new Set(docs.map((d) => d.sessionId))];
          return { sessions: ids.map(session), documents: docs, complete: true };
        }),
        events: Stream.empty,
        dispatch: (attempt) =>
          Effect.gen(function* () {
            wire.sent.push(attempt.requestId);
            const hook = beforeSend.get(attempt.key);
            beforeSend.delete(attempt.key);
            if (hook) yield* hook;
            sessionOf.set(attempt.requestId, attempt.sessionId);
            return yield* slot(attempt.sessionId).withPermit(
              Effect.gen(function* () {
                if (cancelledBeforeSend.has(attempt.requestId))
                  return {
                    outcome: { kind: "refused", message: "cancelled in the slot" },
                    ranOn: null,
                    evidence: null,
                  } satisfies Dispatched;
                const reply = yield* transport.exchange(attempt.sessionId, {
                  method: "POST",
                  path: "/op/run",
                  body: JSON.stringify({
                    requestId: attempt.requestId,
                    key: attempt.key,
                    body: attempt.body,
                  }),
                });
                const answer = yield* decode(reply.status, reply.body);
                return forged.has(attempt.key) && answer.evidence
                  ? { ...answer, evidence: { sha256: sha256Hex("forged"), sizeBytes: 6 } }
                  : answer;
              }),
            );
          }).pipe(Effect.catchTag("TransportLost", (error) => Effect.succeed(lost(error)))),
        opState: (sessionId, requestId) =>
          Effect.suspend(() => {
            wire.reads.push(requestId);
            return transport.exchange(sessionId, {
              method: "GET",
              path: `/op/${encodeURIComponent(requestId)}`,
            });
          }).pipe(
            Effect.flatMap((reply) => decode(reply.status, reply.body)),
            // As the production Fleet: a lost read is no answer about the write. `dispatched`
            // says whether the GET itself left, never whether Revit admitted the op.
            Effect.catchTag("TransportLost", (error) =>
              Effect.succeed<Dispatched>({
                outcome: {
                  kind: "unknown",
                  dispatched: error.sent !== "not-sent",
                  message: "Transport lost while querying Revit opState.",
                },
                ranOn: null,
                evidence: null,
              }),
            ),
          ),
        cancel: (requestId) =>
          Effect.gen(function* () {
            const session = sessionOf.get(requestId);
            if (!session) return;
            wire.cancels.push(requestId);
            cancelledBeforeSend.add(requestId);
            // No slot: cancel never waits behind the in-flight `POST /op/run`.
            yield* transport
              .exchange(session, {
                method: "POST",
                path: `/op/${encodeURIComponent(requestId)}/cancel`,
              })
              .pipe(Effect.ignore);
          }),
      });
    }),
  );

/* ── Harness ───────────────────────────────────────────────────────────────────────────────── */

export const SESSION = "sess-1";
export const DOC = "doc:rvt-1" as DocumentKey;
export const fence = { incarnationId: "inc-1", openId: "open-1", keyEpoch: 0 };
export const session = (sessionId: string): RevitSessionRef => ({
  sessionId,
  process: { id: 4242, startUtcUnixMs: 1_700_000_000_000, instanceId: `inst-${sessionId}` },
  year: 2026,
  sdkSessionId: null,
  buildStamp: null,
  selector: { lane: "test", serviceName: sessionId, sourceRoot: null, installedRoot: null },
});

export const bootHost = (
  name: string,
  options: {
    readonly steps?: ReadonlyArray<StepContribution>;
  } = {},
) =>
  Effect.gen(function* () {
    const memory = createInMemoryTestLayer({ serviceName: name });
    const documents = yield* Ref.make<ReadonlyArray<FleetDocument>>([
      {
        sessionId: SESSION,
        act: { key: DOC, fence },
        title: "Model",
        isActive: true,
        changeRevision: 1,
      },
    ]);
    const wire = { sent: [] as string[], reads: [] as string[], cancels: [] as string[] };
    const forged = new Set<string>();
    const beforeSend = new Map<string, Effect.Effect<void>>();
    const deps: string[] = [];
    const feed = Layer.succeed(FeedDeps, {
      record: (dep) => Effect.sync(() => void deps.push(dep)),
    });
    // The ports and the Fleet outlive any one journal, as pe.db and Revit outlive a host process.
    const ports = Context.merge(
      yield* Layer.build(
        wireFleet(documents, wire, forged, beforeSend).pipe(Layer.provideMerge(memory.layer)),
      ),
      yield* Layer.build(feed),
    );
    const services = Layer.mergeAll(journalLayer(), revitReadLayer, homeReadLayer()).pipe(
      Layer.provide(
        Layer.succeed(HostContributions, { ...HostContributions.none, steps: options.steps ?? [] }),
      ),
      // One route registry per host process, as `hostCoreLayer` builds it.
      Layer.provideMerge(workRoutesLayer),
      Layer.provide(Layer.succeedContext(ports)),
    );
    /** One host process: the journal's services in their own scope, over the shared ports. */
    const start = Effect.gen(function* () {
      const scope = yield* Scope.fork(yield* Effect.scope);
      return {
        ctx: Context.merge(ports, yield* Layer.buildWithScope(services, scope)),
        stop: Scope.close(scope, Exit.void),
      };
    });
    const first = yield* start;
    yield* memory.controls.revit.addSession(session(SESSION));
    return {
      ...first,
      start,
      controls: memory.controls,
      cancels: wire.cancels,
      sent: wire.sent,
      reads: wire.reads,
      deps,
      forged,
      beforeSend,
    };
  });
export type Host = Effect.Success<ReturnType<typeof bootHost>>;
/** A host restart: this journal stops (its runs are interrupted), a fresh one boots on the same
 *  pe.db and Revit wire, and nothing in memory (runs, parked recoveries, `Command`s) survives. */
export const restart = (host: Host) =>
  host.stop.pipe(
    Effect.andThen(host.start),
    Effect.map((next): Host => ({ ...host, ...next })),
  );

/** Everything a harness call may need: the journal's four services, the reads, and the caller. */
type HostR =
  | RequestIdentity
  | ActionJournal
  | RunRegistry
  | WorkRead
  | WorkWrite
  | WorkRoutes
  | FeedDeps
  | RevitRead
  | HomeRead;
export const human: Caller = { kind: "human", via: "local" };
export const pea = (
  thread: string,
  turn: string,
  root?: { thread: string; turn: string },
): Caller => ({
  kind: "pea",
  context: `t3:${thread}`,
  thread,
  run: { thread, turn },
  ...(root && { root }),
});
export const as =
  (host: Host, caller: Caller) =>
  <A, E>(effect: Effect.Effect<A, E, HostR>) =>
    effect.pipe(
      Effect.provideService(RequestIdentity, {
        requestId: crypto.randomUUID(),
        caller,
        readOnly: false,
      }),
      Effect.provide(host.ctx),
    );
export const asWrite =
  (host: Host, caller: Caller) =>
  <A, E>(fn: (by: Writer) => Effect.Effect<A, E, HostR>) =>
    writer({ requestId: crypto.randomUUID(), caller, readOnly: false }).pipe(
      Effect.flatMap(fn),
      Effect.provideService(RequestIdentity, {
        requestId: crypto.randomUUID(),
        caller,
        readOnly: false,
      }),
      Effect.provide(host.ctx),
    );
export const docTarget: ExecutionTarget = { kind: "document", key: DOC, fence };

/** Helper command for tests: resolves exact session/document target and executes one or more steps. */
export const testCommand = (
  key: string,
  steps: ReadonlyArray<{
    readonly key: string;
    readonly via?: string;
    readonly requestId?: string;
  }> = [{ key }],
  options: { readonly target?: ExecutionTarget; readonly pressOn?: boolean } = {},
): Command<
  Record<string, unknown>,
  {
    readonly sessionId: string | null;
    readonly target: ExecutionTarget;
    readonly input: Record<string, unknown>;
  }
> => ({
  key,
  bind: (input) =>
    Effect.gen(function* () {
      const target = options.target ?? docTarget;
      const needsNative = steps.some((s) => !s.via);
      let sessionId =
        (target.kind === "session" || target.kind === "document") && target.session
          ? target.session
          : null;
      if (needsNative && !sessionId) {
        if (target.kind !== "document")
          return yield* new Refused({
            problem: "target.no-session",
            message: "A Revit step needs a session or document target",
            status: 422,
          });
        const docs = (yield* (yield* RevitRead).roster).documents;
        const match = docs.find((d) => d.act.key === target.key);
        if (!match)
          return yield* new Refused({
            problem: "target.document-closed",
            message: `${target.key} is not open in this exact lifetime`,
            status: 409,
          });
        sessionId = match.sessionId;
      }
      return {
        prepared: { sessionId, target, input },
        claims: [],
        consumes: [],
        footprint: [],
        target:
          sessionId && target.kind === "document" ? { ...target, session: sessionId } : target,
      };
    }),
  run: (prepared, step) =>
    Effect.gen(function* () {
      const act =
        prepared.target.kind === "document" && "fence" in prepared.target
          ? { key: prepared.target.key, fence: prepared.target.fence }
          : null;
      const results: unknown[] = [];
      for (const spec of steps) {
        const exec = spec.via
          ? step.contributed({
              kind: spec.via,
              key: spec.key,
              input: prepared.input,
              requestId: spec.requestId,
            })
          : step.native({
              key: spec.key,
              sessionId: prepared.sessionId ?? "",
              body: prepared.input,
              target: act,
              requestId: spec.requestId,
            });
        const sent = options.pressOn
          ? yield* exec.pipe(Effect.catch(() => Effect.succeed(null)))
          : yield* exec;
        if (!sent) continue;
        if (sent.outcome.kind === "succeeded") results.push(sent.outcome.result ?? null);
        else if (!options.pressOn) return {};
      }
      return { result: steps.length === 1 ? (results[0] ?? null) : results };
    }),
});
export const attempts = (host: Host, commandId: string) =>
  Context.get(host.ctx, AuthorityDb)
    .read((db) =>
      db
        .select({
          id: peDbSchema.opAttempt.id,
          kind: peDbSchema.opAttempt.kind,
          state: peDbSchema.opAttempt.state,
          evidence: peDbSchema.opAttempt.evidenceSha,
          dispatched: peDbSchema.opAttempt.dispatchedMs,
        })
        .from(peDbSchema.opAttempt)
        .where(eq(peDbSchema.opAttempt.commandId, commandId))
        .orderBy(peDbSchema.opAttempt.ord)
        .all(),
    )
    .pipe(Effect.orDie);
export const refusal = <A>(effect: Effect.Effect<A, { readonly problem: string }>) =>
  effect.pipe(Effect.match({ onFailure: (error) => error.problem, onSuccess: () => "admitted" }));

/** Every row count `pe.db` keeps for commands: a refusal before admission moves none of them. */
export const journalRows = (host: Host) =>
  Context.get(host.ctx, AuthorityDb)
    .read((db) => {
      const count = (table: SQLiteTable) =>
        Number(
          db
            .select({ n: sql<number>`count(*)` })
            .from(table)
            .get()!.n,
        );
      return {
        command: count(peDbSchema.command),
        opAttempt: count(peDbSchema.opAttempt),
        hostFact: count(peDbSchema.hostFact),
        kv: count(peDbSchema.kv),
      };
    })
    .pipe(Effect.orDie);
