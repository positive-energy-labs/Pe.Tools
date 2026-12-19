import type { FamiliesReader } from "@pe/families-host";
import { readFamily } from "@pe/families-host";
import {
  ADMISSION_RESEND_HEADER,
  actionAdmissionSchema,
  actionStatusSchema,
  blobUploadSchema,
  documentKeySchema,
  nativePrincipals,
  workKeySchema,
  type ActionAdmission,
  type ActionReceipt,
  type Caller,
  type DocumentActTarget,
  type ExecutionTarget,
} from "@pe/host-contracts/agent";
import type { HomesServices } from "./home-apply.ts";
import { receiptsForWork } from "./host-facts.ts";
import { refusalJson } from "./http-problems.ts";
import type { DesktopReadRuntime } from "./reads/desktop-reads.ts";

import { NodeFileSystem } from "@effect/platform-node";
import type { CatalogReadKey } from "@pe/host-contracts/agent/handle";
import {
  HOST_RPC_BRIDGE_SESSION_HEADER,
  HOST_RPC_ORIGIN_HEADER,
} from "@pe/host-contracts/contracts";
import {
  hostOwnedNativeMessage,
  isHostOwnedNative,
  type HostSessionScope,
  type TsOnlyOperationKey,
  type TsOnlyOperationSchemas,
  type TsOnlyRequest,
} from "@pe/host-contracts/operation-types";
import {
  ActionJournal,
  AuthorityDb,
  ContentStore,
  HeavyReadCache,
  HomeRead,
  HomesService,
  Refused,
  RequestIdentity,
  RevitFleet,
  RevitRead,
  RhvacRunner,
  RunRegistry,
  WorkRead,
  defineCommand,
  documentFreshnessVersion,
  resolveOpenDocument,
  writer,
  type FleetRoster,
  type RequestIdentityValue,
} from "@pe/host-core";
import { FeedDepsNoopLayer } from "@pe/host-core/reads";
import { rememberRehearsedRecipe } from "./local/build-dispatch.ts";
import { dispatchRehearsal } from "./local/rehearsal-dispatch.ts";
import {
  compareDecisions,
  historyHeaders,
  historyReadOnly,
  requireLive,
} from "@pe/host-core/selection";
import { answerSpace, ingestSpaceStaging } from "@pe/host-core/space";
import { localHistory } from "./reads/history-routes.ts";
import { syncImpact } from "./sync-impact.ts";
import { compareSyncOccurrences } from "./sync-store.ts";
import { HomeFiles } from "@pe/host-internal/home-files";
import { CaptureKinds } from "@pe/host-internal/kept-captures";
import { readSettingTiers } from "@pe/host-internal/settings-files";
import { targetHomes } from "@pe/host-internal/target-homes";
import { commandTool } from "@pe/product-catalog/actions";
import {
  isAnyOperationKey,
  isTsOnlyOperationKey,
  tsOnlyOperationSchemas,
} from "@pe/product-catalog/operations";
import { Context, Effect, FiberSet, Layer, Option, Schema } from "effect";
import { HttpRouter, HttpServerResponse as Response, type HttpServerRequest } from "effect/http";
import { z } from "zod";
import { put as putBlob } from "./action-blobs.ts";
import { autodeskCall, makeAutodeskSignIn } from "./autodesk-sign-in.ts";
import { isPageDeniedOperation } from "./capability-act.ts";
import { PictureCaptureStore } from "./captures-route.ts";
import { cloudVersionDownloader } from "./cloud-version.ts";
import {
  bindCommandRuntime,
  hostDoor,
  nativeDispatchDeclaration,
  operationDeclaration,
  requireHostMount,
  type CommandRuntime,
  type Offer,
} from "./command-registry.ts";
import { DesktopHostConfig } from "./desktop-config.ts";
import { notifyCaptureChanged } from "./feed.ts";
import { projectReader } from "./fleet-helpers.ts";
import { admitAnonymousCall, consentedRead, requireEligibleCaller } from "./gateway-catalog.ts";
import { makeFamiliesHeavyStore } from "./heavy-read-stores.ts";
import {
  getBridgeSessionSummary,
  getHostStatus,
  listBridgeSessions,
  openShellPath,
  tailLogs,
} from "./local-ops.ts";
import { DesktopBlobStore } from "./local/blob-store.ts";
import { capturePackage } from "./pod-index.ts";
import {
  productEmitters,
  productFiles,
  productHttp,
  productLocal,
} from "./product-executors.generated.ts";
import { readRibbon } from "./ribbon-settings.ts";
import { readSchedule } from "./schedule-actions.ts";
import {
  readExecutionTarget,
  readSessionScope,
  resolveSessionInRoster,
} from "./session-inventory.ts";
import {
  listPods,
  listRuns,
  readMember,
  resolvePodIdentity,
  saveMember,
  writeMember,
} from "./settings.ts";
import { FindingsRuntime } from "./slots/findings.ts";
import { dispatchPlacementBuild } from "./local/build-dispatch.ts";
import { pointerThread, type ThreadPointers } from "./thread-pointers.ts";
import { settingsGatewayLocal } from "./tiered-settings.ts";

/*
 * The browser/CLI wire over `@pe/host-core` (ADR 0072): `POST /call { key, request? }`, the
 * `/actions` journal doors, product HTTP/local bodies, Families/Family/Schedule reading doors,
 * and blob staging. Every request runs under the door's `RequestIdentity`; every write mints a
 * `Writer` first, so a read-only identity is refused `auth.read-only` before anything runs.
 */

const refuse = (problem: string, status: number, message: string) =>
  new Refused({ problem, status, message });

/** A failure's own words: a plain class's `String()` says [object Object]. */
const said = (error: unknown): string =>
  error !== null && typeof error === "object" && "message" in error
    ? String((error as { message: unknown }).message)
    : String(error);

const isRecord = (value: unknown): value is Record<string, unknown> =>
  Boolean(value) && typeof value === "object" && !Array.isArray(value);

/** Any failure as the `/call` problem body; a `Refused` keeps its own status and code. */
const problemResponse = (error: unknown) => {
  if (error instanceof Refused) return Response.jsonUnsafe(...refusalJson("call", error));
  const status =
    isRecord(error) && typeof error.status === "number" && error.status >= 400
      ? error.status
      : isRecord(error) && typeof error.statusCode === "number"
        ? error.statusCode
        : 500;
  const kind = status < 500 ? "InvalidRequest" : "HostFailure";
  const message = said(error);
  return Response.jsonUnsafe(
    { kind, message, status, error: { kind, message, status } },
    { status, headers: { "content-type": "application/problem+json" } },
  );
};

/* ── Targets ─────────────────────────────────────────────────────────────────────────────── */

/**
 * The target a native read runs on. A named target is taken as named (core resolves it against the
 * roster and refuses a closed or ambiguous one); an unnamed one is the sole connected session, or
 * nothing at all for a document read: there is no active-document fallback. Each refusal is a typed
 * failure the `/call` problem mapping answers with its own status; thrown, it would be a defect (500).
 */
const nativeTarget = (
  needs: string,
  named: ExecutionTarget | undefined,
  roster: FleetRoster,
): Effect.Effect<ExecutionTarget, Refused> => {
  if (named) return Effect.succeed(named);
  if (needs !== "nothing" && needs !== "session")
    return Effect.fail(
      refuse(
        "read.target",
        409,
        "A matching exact open document lifetime is required; no active-document fallback",
      ),
    );
  const [only, ...more] = roster.sessions;
  if (!only) return Effect.fail(refuse("no-revit-session", 503, "No Revit session is connected."));
  if (more.length)
    return Effect.fail(
      refuse(
        "session-ambiguous",
        409,
        `More than one Revit session is connected; name one in '${HOST_RPC_BRIDGE_SESSION_HEADER}'.`,
      ),
    );
  return Effect.succeed({ kind: "session", session: only.sessionId });
};

/** What the call ran against, as headers: a tool card shows what was touched, not what was typed. */
export function resolvedTargetHeaders(target: ExecutionTarget): Record<string, string> {
  if (target.kind === "document")
    return {
      ...(target.session ? { "x-pe-resolved-session": target.session } : {}),
      "x-pe-resolved-document-key": encodeURIComponent(target.key),
      ...("fence" in target && target.fence
        ? { "x-pe-resolved-fence": encodeURIComponent(JSON.stringify(target.fence)) }
        : {}),
    };
  if (target.kind === "session") return { "x-pe-resolved-session": target.session };
  return {};
}

/* ── Host-local operations ───────────────────────────────────────────────────────────────── */

class InvalidHostRequest extends Schema.TaggedError<InvalidHostRequest>()("InvalidHostRequest", {
  key: Schema.String,
  message: Schema.String,
  status: Schema.Number,
}) {}
const invalid = (key: string, message: string) =>
  new InvalidHostRequest({ key, message, status: 400 });

const decodeRequest = Effect.fnUntraced(function* <K extends TsOnlyOperationKey>(
  key: K,
  request: unknown,
) {
  const schemas = tsOnlyOperationSchemas[key] as { request?: Schema.Codec<unknown> };
  if (!schemas.request) return {} as TsOnlyRequest<K>;
  return (yield* Schema.decodeUnknownEffect(schemas.request, { onExcessProperty: "error" })(
    request ?? {},
  ).pipe(Effect.mapError((error) => invalid(key, error.message)))) as TsOnlyRequest<K>;
});

/** Local operations whose request body selects History points or alternatives. */
const LOCAL_HISTORY_BODY_KEYS: ReadonlySet<string> = new Set([
  "decision.compare",
  "document.sync.impact",
] satisfies ReadonlyArray<keyof typeof localReadEntries>);

type LocalCall = {
  readonly request: unknown;
  /** The History point this side views (the request's own header); absent reads live. */
  readonly point?: string | undefined;
  /** A History point is held on this request, even when Compare makes this side read live. */
  readonly held?: boolean;
  readonly scope: HostSessionScope;
  readonly identity: RequestIdentityValue;
  readonly aps: ReturnType<typeof makeAutodeskSignIn>;
  readonly pointers: ThreadPointers;
};

/**
 * The homes a host-local call reads, resolving a targeted document's project home from `@pe/host-core`
 * `RevitFleet`'s roster (`FleetDocument.projectHome`).
 */
const homesOf = ({ scope }: LocalCall) =>
  Effect.gen(function* () {
    return yield* targetHomes(yield* RevitFleet, scope);
  });

const rosterStatus = Effect.gen(function* () {
  const roster = yield* (yield* RevitFleet).roster;
  return yield* getHostStatus({
    connected: roster.sessions.length > 0,
    runtimeMatch: roster.complete ? "verified" : "unknown",
  });
});

const sessionRows = Effect.gen(function* () {
  const fleet = yield* RevitFleet;
  return yield* listBridgeSessions(fleet.roster);
});

type LocalReadKey = {
  [K in TsOnlyOperationKey]: TsOnlyOperationSchemas[K] extends { effect: infer E }
    ? E extends "Read" | "TransactRead"
      ? K
      : never
    : K;
}[TsOnlyOperationKey];
/** A local read whose row needs a document runs on a native target, resolved as a native read's. */
type TargetedLocalReadKey = {
  [K in LocalReadKey]: TsOnlyOperationSchemas[K] extends { needs: infer N }
    ? N extends "nothing"
      ? never
      : K
    : never;
}[LocalReadKey];
type ReadOnlyLocalOperationKey = Exclude<LocalReadKey, TargetedLocalReadKey>;

/**
 * Reads a viewed History point admits: each resolves its inputs against that point through the one
 * selection resolver. Every other read and every write stays closed at a point.
 */
const pointReadEntries = {
  // The one Space dispatch. A dated ask (or any ask at a point) replays retained evidence only; a
  // live ask may acquire missing evidence from the open document, never while a point is held.
  "space.query": (call: LocalCall) =>
    Effect.flatMap(decodeRequest("space.query", call.request), (input) =>
      input.alternative && call.held
        ? Effect.fail(
            refuse("read.invalid", 400, "An alternative cannot be combined with a History point."),
          )
        : answerSpace(
            input,
            call.point ?? null,
            // A Page asks retained evidence only (r-host-space-query-axes): its door binds no opening.
            !call.held && call.identity.caller.kind !== "page",
            call.scope,
          ).pipe(Effect.provideService(RequestIdentity, call.identity)),
    ),
};

const localReadEntries = {
  ...pointReadEntries,
  "pointers.list": (call: LocalCall) =>
    Effect.gen(function* () {
      const input = yield* decodeRequest("pointers.list", call.request);
      return call.pointers.read(pointerThread(call.identity.caller, input.thread));
    }),
  "host.status": () => rosterStatus,
  "host.topology": () =>
    Effect.gen(function* () {
      // The operator's map: host identity + all sessions in one snapshot (ADR 0003).
      return {
        observedAtUtc: new Date().toISOString(),
        host: yield* rosterStatus,
        sessions: (yield* sessionRows).sessions,
      };
    }),
  "bridge.sessions.list": () => sessionRows,
  "bridge.sessions.summary": ({ scope }: LocalCall) =>
    Effect.gen(function* () {
      const roster = yield* (yield* RevitFleet).roster;
      const sessionId =
        Object.keys(scope).length === 0 && roster.sessions.length <= 1
          ? roster.sessions[0]?.sessionId
          : (yield* resolveSessionInRoster(roster, scope)).sessionId;
      return yield* getBridgeSessionSummary(roster, sessionId);
    }),
  "toolbar.ribbon.read": ({ request, scope }: LocalCall) =>
    Effect.gen(function* () {
      return yield* readRibbon(
        yield* decodeRequest("toolbar.ribbon.read", request),
        scope,
        yield* RevitFleet,
      );
    }),
  "logs.tail": (call: LocalCall) =>
    Effect.flatMap(decodeRequest("logs.tail", call.request), tailLogs),
  // J5: two sync occurrences from host storage; no roster, no native read.
  "document.sync.compare": (call: LocalCall) =>
    Effect.flatMap(decodeRequest("document.sync.compare", call.request), ({ before, after }) =>
      Effect.map(compareSyncOccurrences(before, after), (result) =>
        result.status === "gap"
          ? {
              status: "gap" as const,
              afterSource: null,
              arrived: [],
              departed: [],
              moved: [],
              changed: [],
              unchanged: 0,
              gaps: result.gaps,
            }
          : {
              status: "compared" as const,
              afterSource: result.afterSource,
              ...result.diff,
              gaps: [],
            },
      ),
    ),
  // J10: which alternatives a sync reaches and why, from host storage and offline Pe.Space only.
  "document.sync.impact": (call: LocalCall) =>
    Effect.flatMap(decodeRequest("document.sync.impact", call.request), syncImpact),
  // J10: one selection owner resolves both sides, for the web Compare view and Pea alike.
  "decision.compare": (call: LocalCall) =>
    Effect.flatMap(decodeRequest("decision.compare", call.request), (input) =>
      compareDecisions(input, call.scope),
    ),
  "pod.list": (call: LocalCall) =>
    Effect.gen(function* () {
      const input = yield* decodeRequest("pod.list", call.request);
      const homes = yield* homesOf(call);
      return input.projection === "identity"
        ? yield* resolvePodIdentity(input.folder, homes)
        : yield* listPods(homes);
    }),
  "pod.capture": (call: LocalCall) =>
    Effect.gen(function* () {
      const { pod } = yield* decodeRequest("pod.capture", call.request);
      const { id, folder, directory, entrypoints, contributions, memberBundle, sourceBundle } =
        yield* Effect.tryPromise({
          try: () => capturePackage(pod),
          catch: (error) => error,
        });
      return { id, folder, directory, entrypoints, contributions, memberBundle, sourceBundle };
    }),
  "pod.runs": (call: LocalCall) =>
    Effect.flatMap(decodeRequest("pod.runs", call.request), listRuns),
  "settings.tiers.read": (call: LocalCall) =>
    Effect.gen(function* () {
      const { owner } = yield* decodeRequest("settings.tiers.read", call.request);
      return { tiers: readSettingTiers(owner, (yield* homesOf(call)).pointer) };
    }),
  "pod.member.read": (call: LocalCall) =>
    Effect.gen(function* () {
      return yield* readMember(
        yield* decodeRequest("pod.member.read", call.request),
        yield* homesOf(call),
      );
    }),
  "aps.auth.status": (call: LocalCall) =>
    Effect.flatMap(decodeRequest("aps.auth.status", call.request), (input) =>
      autodeskCall(() => call.aps.status(input)),
    ),
  "aps.auth.token": (call: LocalCall) =>
    Effect.flatMap(decodeRequest("aps.auth.token", call.request), (input) =>
      autodeskCall(() => call.aps.token(input)),
    ),
} satisfies Record<
  ReadOnlyLocalOperationKey,
  (call: LocalCall) => Effect.Effect<unknown, unknown, unknown>
>;

const hasLocalReadEntry = (key: string): key is keyof typeof localReadEntries =>
  Object.hasOwn(localReadEntries, key);

/**
 * The host answers these native operations itself, on the native target a native read resolves:
 * `rehearsal.run` is bound, routed, kept and re-spelled by its one dispatch, never passed raw.
 */
const targetedReadEntries = {
  "rehearsal.run": (request: unknown, target: ExecutionTarget) =>
    dispatchRehearsal(request, target).pipe(
      Effect.tap((answer) => rememberRehearsedRecipe(request, answer)),
    ),
} satisfies Record<
  TargetedLocalReadKey,
  (request: unknown, target: ExecutionTarget) => Effect.Effect<unknown, unknown, unknown>
>;
const targetedRead = (key: string): TargetedLocalReadKey | undefined =>
  Object.hasOwn(targetedReadEntries, key) ? (key as TargetedLocalReadKey) : undefined;

/* ── /call ───────────────────────────────────────────────────────────────────────────────── */

const unknownBodyKeyMessage = (key: string) => {
  const base = `unknown top-level body key '${key}'; the /call envelope is exactly { key, request? }`;
  return key === "bridgeSessionId"
    ? `${base}. Session targeting is not a body field — pass it in the '${HOST_RPC_BRIDGE_SESSION_HEADER}' header.`
    : `${base}.`;
};

const callBody = (req: HttpServerRequest.HttpServerRequest) =>
  Effect.gen(function* () {
    const body = yield* req.json.pipe(
      Effect.mapError(() => invalid("host.call", "unreadable JSON body")),
    );
    if (!isRecord(body) || typeof body.key !== "string")
      return yield* invalid("host.call", "body must be { key: string, request?: object }");
    const extra = Object.keys(body).find((key) => key !== "key" && key !== "request");
    if (extra) return yield* invalid("host.call", unknownBodyKeyMessage(extra));
    return { key: body.key, request: body.request };
  });

/** A native read through `RevitRead` (the core's only Revit read door), under this identity. */
const nativeRead = (
  key: string,
  needs: string,
  request: unknown,
  named: ExecutionTarget | undefined,
) =>
  Effect.gen(function* () {
    const roster = yield* (yield* RevitFleet).roster;
    const target = yield* nativeTarget(needs, named, roster);
    // `/call` names no derived command: `via: null`, so Revit refuses an internal key here (D-015).
    const answer = yield* (yield* RevitRead)
      .native(key as CatalogReadKey, { via: null, request: (request ?? {}) as never, target })
      .pipe(Effect.provide(FeedDepsNoopLayer));
    // A Space answer's private staging receipt becomes a stored observation before it is returned.
    return { value: yield* ingestSpaceStaging(answer.body as unknown), target };
  });

/**
 * A consented read-only script (`scripting.execute` in ReadOnly mode): Revit rolls its changes back,
 * so it reads, but it is not a declared native Read. It goes through the journal like every other
 * dispatch, as this caller's own action, and the answer is its receipt's result.
 */
const readOnlyScript = (
  identity: RequestIdentityValue,
  key: string,
  request: unknown,
  target: ExecutionTarget | undefined,
) =>
  Effect.gen(function* () {
    if (target?.kind !== "document")
      return yield* refuse(
        "script.target",
        409,
        "A script runs on one exact open document: name it in the document key header.",
      );
    const journal = yield* ActionJournal;
    const by = yield* writer(identity);
    const body = isRecord(request) ? request : {};
    const cmd = defineCommand(
      { key },
      {
        bind: (input: Record<string, unknown>) =>
          Effect.gen(function* () {
            const sessionId = target.session || (yield* resolveOpenDocument(target)).sessionId;
            return {
              prepared: { sessionId, input },
              claims: [],
              consumes: [],
              footprint: [],
              target: { ...target, session: sessionId },
            };
          }),
        run: (p, step) =>
          step
            .native({
              key,
              sessionId: p.sessionId,
              body: p.input,
              target: "fence" in target ? { key: target.key, fence: target.fence } : null,
            })
            .pipe(
              Effect.map((s) =>
                s.outcome.kind === "succeeded" ? { result: s.outcome.result ?? null } : {},
              ),
            ),
      },
    );
    const settled = yield* journal
      .execute(cmd, body, by, { id: identity.requestId, target, wait: true })
      .pipe(Effect.provide(FeedDepsNoopLayer));
    if (settled.state !== "succeeded")
      return yield* refuse(
        "script.failed",
        409,
        `Script action '${settled.id}' ended ${settled.state}${"error" in settled && settled.error ? `: ${settled.error}` : ""}.`,
      );
    return { value: "result" in settled ? settled.result : null, target };
  });

const originClass = (caller: Caller) =>
  caller.kind === "human"
    ? "human"
    : caller.kind === "pea"
      ? "pea"
      : caller.kind === "page"
        ? "page"
        : caller.kind === "external-mcp"
          ? "external"
          : "system";

type ReadCallInput = {
  readonly key: string;
  readonly request: unknown;
  /** The History point this side views; only a declared point read reaches here with one. */
  readonly point?: string | undefined;
  /** A History point is held on this request (Compare included). */
  readonly held?: boolean;
  readonly scope: HostSessionScope;
  readonly named: ExecutionTarget | undefined;
  readonly identity: RequestIdentityValue;
};

const refuseMutationOnCall = (caller: Caller, key: string) =>
  caller.kind === "page"
    ? refuse("grant.context-cannot-hold", 403, `Pages cannot invoke '${key}' through /call.`)
    : refuse(
        "operation.mutation",
        409,
        "Submit the original exact admission to /actions; raw mutation dispatch is retired",
      );

const runReadOperation = (
  aps: ReturnType<typeof makeAutodeskSignIn>,
  pointers: ThreadPointers,
  offer: Offer,
  kept: CaptureKinds,
) =>
  Effect.fn("Call.readOperation")(function* ({
    key,
    request,
    point,
    held,
    scope,
    named,
    identity,
  }: ReadCallInput) {
    const { caller } = identity;
    if (key.startsWith("pod.") && !isAnyOperationKey(key))
      return yield* refuse("permission.undeclared", 403, `Pod query has no admitted route: ${key}`);
    yield* Effect.try({ try: () => admitAnonymousCall(caller, key), catch: (error) => error });
    if (caller.kind === "page" && isPageDeniedOperation(key))
      return yield* refuse(
        "grant.context-cannot-hold",
        403,
        `Pages cannot invoke '${key}' through /call.`,
      );
    if (Object.hasOwn(productLocal, key)) {
      const localOp = productLocal[key]!;
      if (localOp.effect === "SessionWrite") return yield* refuseMutationOnCall(caller, key);
      const rhvacRunner = yield* RhvacRunner;
      const value = yield* localOp
        .run(request, offer)
        .pipe(
          Effect.provideService(RhvacRunner, rhvacRunner),
          Effect.provideService(RequestIdentity, identity),
        );
      return { value: value ?? null };
    }
    const targeted = targetedRead(key);
    if (targeted) {
      const roster = yield* (yield* RevitFleet).roster;
      const row = tsOnlyOperationSchemas[targeted];
      const target = yield* nativeTarget(row.needs, named, roster);
      const value = yield* targetedReadEntries[targeted](request, target).pipe(
        Effect.provideService(RequestIdentity, identity),
      );
      return { value, target };
    }
    if (isTsOnlyOperationKey(key)) {
      if (!hasLocalReadEntry(key)) return yield* refuseMutationOnCall(caller, key);
      return {
        value:
          (yield* localReadEntries[key]({
            request,
            point,
            held,
            scope,
            identity,
            aps,
            pointers,
          })) ?? null,
      };
    }
    const entry = operationDeclaration(key) ?? {};
    const emitter = Object.hasOwn(productEmitters, key) ? productEmitters[key] : undefined;
    if (entry.saved || (entry.snapshot && !emitter))
      return yield* refuse(
        "operation.unavailable",
        409,
        `${key} is a product body that is not served on this host yet.`,
      );
    const native = nativeDispatchDeclaration(key);
    if (!native)
      return yield* refuse(
        "read.contract",
        404,
        `No generated native operation contract for ${key}`,
      );
    yield* Effect.try({
      try: () =>
        requireEligibleCaller({ key, principal: nativePrincipals(native.actor) }, caller, "/call"),
      catch: (error) => error,
    });
    const reads = native.effect === "Read" || native.effect === "TransactRead";
    if (reads && emitter) {
      if (named?.kind !== "document")
        return yield* refuse("read.target", 409, "Snapshot requires an exact open document");
      const { act, sessionId, openDoc } = yield* resolveOpenDocument(named);
      const target = { kind: "document" as const, ...act, session: sessionId };
      const opening = { ...act, version: documentFreshnessVersion(openDoc) };
      const collect = yield* emitter.bind({ target, request }, offer);
      let value: unknown;
      yield* kept.of(emitter.kind, emitter.schema).acquire(
        opening,
        collect.pipe(
          Effect.provideService(RequestIdentity, identity),
          Effect.map((answer) => {
            value = answer.value;
            return answer.capture;
          }),
        ),
      );
      notifyCaptureChanged({ kind: "kept" });
      return { value, target };
    }
    const result = reads
      ? yield* nativeRead(key, native.needs, request, named).pipe(
          Effect.provideService(RequestIdentity, identity),
        )
      : entry.script &&
          consentedRead(caller, key, request, named?.kind === "document" ? named : undefined)
        ? yield* readOnlyScript(identity, key, request, named)
        : yield* refuse(
            "operation.mutation",
            409,
            "Submit the original exact admission to /actions; raw mutation dispatch is retired",
          );
    return { value: result.value ?? null, target: result.target };
  });

/* ── /actions ────────────────────────────────────────────────────────────────────────────── */

const actionsAdmit = (runtime: CommandRuntime) =>
  Effect.fn("Actions.admit")(function* (req: HttpServerRequest.HttpServerRequest) {
    yield* requireLive(req.headers);
    const identity = yield* RequestIdentity;
    // A read-only identity never reaches the journal; mint Writer BEFORE body decoding so read-only
    // callers receive `403 auth.read-only` even on an empty body.
    const by = yield* writer(identity);
    const body = yield* req.json;
    const admission = yield* Effect.try({
      try: () => actionAdmissionSchema.parse(body),
      catch: (error) => invalid("actions.admit", said(error)),
    });
    const sentAt = req.headers[ADMISSION_RESEND_HEADER];
    const row = yield* runtime
      .execute(admission, by, {
        wait: false,
        ...(sentAt !== undefined ? { resent: true, sentAt } : {}),
      })
      .pipe(Effect.provide(FeedDepsNoopLayer));
    return Response.jsonUnsafe(row, { status: row.state === "running" ? 202 : 200 });
  });

const WAIT_MAX_MS = 30_000;

const actionsRead = Effect.fn("Actions.read")(function* (req: HttpServerRequest.HttpServerRequest) {
  const journal = yield* ActionJournal;
  const query = new URL(req.url, "http://host").searchParams;
  // Receipts are matched by document key, so they still answer after a reopen (ADR 0060).
  const named = readExecutionTarget(req.headers, "native-key");
  const document = named?.kind === "document" ? named.key : undefined;
  const id = query.get("id") ?? undefined;
  const read = journal.read({ ...(id ? { id } : {}), ...(document ? { document } : {}) });
  let rows: ReadonlyArray<ActionReceipt> = yield* read;
  const wait = Number(query.get("wait") ?? 0);
  if (id && rows.length && Number.isFinite(wait) && wait > 0) {
    yield* journal.wait(id).pipe(Effect.timeoutOption(Math.min(wait, WAIT_MAX_MS)), Effect.ignore);
    rows = yield* read;
  }
  if (query.has("work"))
    rows = receiptsForWork([...rows], workKeySchema.parse(JSON.parse(query.get("work")!)));
  if (query.has("tool"))
    rows = rows.filter((row) => commandTool(row.key)?.name === query.get("tool"));
  return Response.jsonUnsafe(id ? rows : actionStatusSchema.array().parse(rows));
});

const actionCancel = Effect.fn("Actions.cancel")(function* (
  req: HttpServerRequest.HttpServerRequest,
) {
  yield* requireLive(req.headers);
  const identity = yield* RequestIdentity;
  const body = yield* req.json;
  if (!isRecord(body) || typeof body.id !== "string")
    return yield* invalid("action.cancel", "An original action ID is required");
  const journal = yield* ActionJournal;
  // Only a receipt this caller may see can be stopped by it.
  const [visible] = yield* journal.read({ id: body.id });
  if (!visible)
    return yield* refuse("action.unknown", 404, `Action '${body.id}' has no admitted receipt`);
  const { receipt, signalled } = yield* journal.cancel(body.id, yield* writer(identity));
  // 202: a cancel reached a running native request; 200: settled, nothing was signalled to Revit.
  return Response.jsonUnsafe(receipt, { status: signalled ? 202 : 200 });
});

const blobUpload = Effect.fn("Blobs.put")(function* (req: HttpServerRequest.HttpServerRequest) {
  yield* requireLive(req.headers);
  const identity = yield* RequestIdentity;
  if (identity.caller.kind !== "human" && identity.caller.kind !== "pea")
    return yield* refuse("upload.caller", 403, "Upload requires a human or Pea caller");
  // A read-only session, or a stopped or ended Pea turn, stages nothing (ADR 0038).
  yield* writer(identity);
  const body = yield* req.json;
  const input = yield* Effect.try({
    try: () => blobUploadSchema.parse(body),
    catch: (error) => invalid("blobs.put", said(error)),
  });
  return Response.jsonUnsafe(
    yield* Effect.promise(() => putBlob(Buffer.from(input.base64, "base64"), input.fileName)),
  );
});

/** Every door here answers a failure as its problem body; a `Refused` keeps its code. */
const answered =
  <E, R>(
    handle: (
      req: HttpServerRequest.HttpServerRequest,
    ) => Effect.Effect<Response.HttpServerResponse, E, R>,
  ) =>
  (req: HttpServerRequest.HttpServerRequest) =>
    handle(req).pipe(Effect.catch((error) => Effect.succeed(problemResponse(error))));

const route = <E, R>(
  id: string,
  kind: Parameters<typeof hostDoor>[1],
  handle: (
    req: HttpServerRequest.HttpServerRequest,
  ) => Effect.Effect<Response.HttpServerResponse, E, R>,
) => {
  const door = hostDoor(id, kind);
  return HttpRouter.add(door.method, door.path, answered(handle));
};

export const blobUploadRoute = route("blobs.put", "File", blobUpload);

/** The `/call`, `/actions` and blob doors over `@pe/host-core` + the host's single Work/Pointers graph. */
export const makeCallRoute = Effect.fn("makeCallRoute")(function* (composition: {
  readonly origin: () => string;
  readonly readRuntime: DesktopReadRuntime;
  readonly families?: FamiliesReader["Service"];
  readonly pointers: ThreadPointers;
  readonly workspace: import("@pe/runtime").RouteWorkspace;
}) {
  if (process.env.PE_TOOLS_CALL_FORWARD?.trim().replace(/\/$/, ""))
    return yield* Effect.die(
      Error("Host forwarding is disabled: execution requires this runtime's own host and Revit."),
    );
  const aps = makeAutodeskSignIn();
  yield* Effect.addFinalizer(() => Effect.sync(aps.close));
  const config = yield* DesktopHostConfig;
  const fleet = yield* RevitFleet;
  const revitRead = yield* RevitRead;
  const journal = yield* ActionJournal;
  const cache = yield* HeavyReadCache;
  const authorityDb = yield* AuthorityDb;
  const homesServices = yield* Effect.context<HomesServices>().pipe(
    Effect.map(Context.pick(HomesService, ContentStore, AuthorityDb, RunRegistry)),
  );
  const pictures = yield* PictureCaptureStore;
  const homeFiles = yield* HomeFiles;
  const captureReads = yield* FiberSet.make();
  const runCallback = yield* FiberSet.runtimePromise(captureReads)();
  const kept = new CaptureKinds({
    db: authorityDb,
    blobs: yield* DesktopBlobStore,
    roster: fleet.roster,
    run: runCallback,
  });
  const offer: Offer = { cache, files: homeFiles, captures: { kept } };
  composition.readRuntime.productFile = (name, args, opening) =>
    Effect.gen(function* () {
      const file = productFiles[name];
      if (!file)
        return yield* new Refused({
          problem: "read.file-unknown",
          status: 404,
          message: `Unknown product file ${name}`,
        });
      const roster = yield* fleet.roster;
      const sessions = yield* listBridgeSessions(Effect.succeed(roster));
      const read = Effect.tryPromise({
        try: () =>
          file.run(args, {
            deps: offer,
            sessions: async () => sessions,
            document: async (key) => ({
              address: roster.documents.find((d) => d.act.key === key)?.address ?? null,
            }),
          }),
        catch: (error) => new Refused({ problem: "read.file", status: 409, message: said(error) }),
      });
      if (!file.emits) return yield* read;
      if (!opening)
        return yield* new Refused({
          problem: "stale-fence",
          status: 409,
          message: "The snapshot document opening changed before the capture could be kept.",
        });
      const capture = yield* kept
        .of(file.emits.kind, file.emits.schema)
        .acquire(opening, read)
        .pipe(
          Effect.mapError((error) =>
            error instanceof Refused
              ? error
              : new Refused({ problem: "read.file", status: 409, message: said(error) }),
          ),
        );
      notifyCaptureChanged({ kind: "kept" });
      return capture;
    });
  const familiesStore = makeFamiliesHeavyStore(cache);
  const settingsLocal = settingsGatewayLocal(
    async (scope) => (await runCallback(targetHomes(fleet, scope))).pointer ?? undefined,
    homesServices,
  );
  type LocalWriteDispatch = (
    localInput: unknown,
    localScope: HostSessionScope | undefined,
    identity: RequestIdentityValue,
  ) => Effect.Effect<unknown, unknown>;

  const homesCtxFor = (localScope: HostSessionScope | undefined) =>
    Effect.gen(function* () {
      const pointer = localScope ? (yield* targetHomes(fleet, localScope)).pointer : undefined;
      return { pointer, homesServices };
    });

  const localWriteEntries: Partial<Record<TsOnlyOperationKey, LocalWriteDispatch>> = {
    "host.shell.open": (localInput) =>
      Effect.flatMap(decodeRequest("host.shell.open", localInput), (req) =>
        openShellPath(req).pipe(Effect.provide(NodeFileSystem.layer)),
      ),
    "pointers.point": (localInput, _scope, identity) =>
      Effect.gen(function* () {
        const input = yield* decodeRequest("pointers.point", localInput);
        return composition.pointers.point(pointerThread(identity.caller, undefined), input);
      }),
    "pointers.dismiss": (localInput, _scope, identity) =>
      Effect.gen(function* () {
        const input = yield* decodeRequest("pointers.dismiss", localInput);
        return composition.pointers.dismiss(pointerThread(identity.caller, input.thread), input.id);
      }),
    "pod.member.write": (localInput, localScope, identity) =>
      Effect.gen(function* () {
        const input = yield* decodeRequest("pod.member.write", localInput);
        const ctx = yield* homesCtxFor(localScope);
        return yield* writeMember(input, ctx).pipe(
          Effect.provideService(RequestIdentity, identity),
        );
      }),
    "pod.member.save": (localInput, localScope, identity) =>
      Effect.gen(function* () {
        const input = yield* decodeRequest("pod.member.save", localInput);
        const ctx = yield* homesCtxFor(localScope);
        return yield* saveMember(input, ctx).pipe(Effect.provideService(RequestIdentity, identity));
      }),
    "aps.auth.login": (localInput) =>
      Effect.flatMap(decodeRequest("aps.auth.login", localInput), (input) =>
        autodeskCall(() => aps.login(input)),
      ),
    "aps.auth.logout": () => autodeskCall(aps.logout),
  };

  const localDispatch: import("./gateway-actions.ts").GatewayLocal = (
    localKey,
    localInput,
    localScope,
    localCtx,
  ) =>
    Effect.gen(function* () {
      const caller = localCtx?.caller ?? ({ kind: "anonymous" } as const);
      const identity: RequestIdentityValue = Option.getOrElse(
        yield* Effect.serviceOption(RequestIdentity),
        () => ({
          requestId: "action-local",
          caller,
          readOnly: caller.kind !== "human" && caller.kind !== "pea",
        }),
      );
      if (Object.hasOwn(settingsLocal, localKey)) {
        return yield* Effect.tryPromise({
          try: () =>
            settingsLocal[localKey as keyof typeof settingsLocal](localInput, localScope, {
              caller: identity.caller,
              identity,
              expectedPath: localCtx?.settingPath,
            }),
          catch: (error) =>
            error && typeof error === "object" && "problem" in error && "status" in error
              ? refuse(
                  String((error as { problem: unknown }).problem),
                  Number((error as { status: unknown }).status),
                  said(error),
                )
              : error,
        });
      }
      const entry = Object.hasOwn(localWriteEntries, localKey)
        ? localWriteEntries[localKey as keyof typeof localWriteEntries]
        : undefined;
      if (entry) return yield* entry(localInput, localScope, identity);
      return yield* refuse(
        "operation.not-local",
        409,
        `${localKey} is not wired for gateway local dispatch`,
      );
    });

  const findings = yield* FindingsRuntime;
  const commandRuntime = bindCommandRuntime(
    journal,
    fleet,
    offer,
    {
      config,
      workspace: composition.workspace,
      pictures,
      families: composition.families,
      homesServices,
      nativeRead: revitRead,
      placementBuild: yield* dispatchPlacementBuild,
      rhvac: yield* RhvacRunner,
      downloadVersion: cloudVersionDownloader(aps),
      findings,
    },
    localDispatch,
    composition.origin,
  );
  yield* commandRuntime.subscribeFleetReconcile;

  const familiesDoor = requireHostMount("GET", "/families/readings", "Reading");
  const familiesReadings = HttpRouter.add(
    familiesDoor.method,
    familiesDoor.path,
    answered((req) =>
      Effect.tryPromise({
        try: async () => {
          const query = new URL(req.url, "http://host").searchParams;
          const id = query.get("id");
          const raw = query.get("work");
          if (id && raw) throw Error("Choose one Families reading lookup");
          if (id) return Response.jsonUnsafe(await familiesStore.families(id));
          if (!raw) return Response.jsonUnsafe([]);
          const work = workKeySchema
            .and(z.object({ route: z.literal("families") }))
            .parse(JSON.parse(raw));
          return Response.jsonUnsafe(await familiesStore.latestFamilies(work));
        },
        catch: (error) => refuse("families.read", 409, said(error)),
      }),
    ),
  );

  const familyReader: Parameters<typeof readFamily>[1] = {
    readWork: (key) => composition.workspace.read(key, "parameter-links"),
    captures: familiesStore,
    projectReader: (t) => projectReader(fleet, t),
  };
  const readFamilyDirect = (
    key: string,
    input: unknown,
    scope: unknown,
    target?: DocumentActTarget & { readonly session?: string },
  ) =>
    readFamily({ key, input, scope, target }, familyReader).pipe(
      Effect.mapError((error) =>
        error instanceof Refused ? error : refuse("family.read", 409, said(error)),
      ),
    );
  const readScheduleDirect = (
    key: string,
    input: unknown,
    target?: DocumentActTarget & { readonly session?: string },
  ) =>
    readSchedule({ key, input, target }, cache, fleet).pipe(
      Effect.mapError((e) => (e instanceof Refused ? e : refuse("schedule.read", 409, said(e)))),
    );
  const docTargetFromHeaders = (headers: HttpServerRequest.HttpServerRequest["headers"]) =>
    Effect.map(fleet.roster, (roster) => {
      const named = readExecutionTarget(headers, "native-key");
      const doc =
        named?.kind === "document"
          ? roster.documents.find((d) => d.act.key === named.key)
          : undefined;
      return doc ? { ...doc.act, session: doc.sessionId } : undefined;
    });

  const familyDoor = requireHostMount("*", "/family/readings", "Reading");
  const familyReadings = HttpRouter.add(
    familyDoor.method,
    familyDoor.path,
    answered((req) =>
      Effect.gen(function* () {
        if (req.method === "POST") {
          const body = yield* req.json;
          if (!isRecord(body) || typeof body.key !== "string")
            return yield* invalid("family.read", "A Family read key is required");
          return Response.jsonUnsafe(
            yield* readFamilyDirect(
              body.key,
              body.input,
              body.scope,
              yield* docTargetFromHeaders(req.headers),
            ),
          );
        }
        const query = new URL(req.url, "http://host").searchParams;
        const value = yield* Effect.tryPromise({
          try: async () => {
            if (query.has("id")) return familiesStore.family(query.get("id")!);
            const scope = workKeySchema.parse(JSON.parse(query.get("scope") ?? "{}"));
            return familiesStore.familyReadings(scope);
          },
          catch: (error) => refuse("family.read", 409, said(error)),
        });
        return Response.jsonUnsafe(value);
      }),
    ),
  );

  const scheduleDoor = requireHostMount("POST", "/schedules/readings", "Reading");
  const scheduleReadings = HttpRouter.add(
    scheduleDoor.method,
    scheduleDoor.path,
    answered((req) =>
      Effect.gen(function* () {
        const body = yield* req.json;
        if (!isRecord(body) || typeof body.key !== "string")
          return yield* invalid("schedule.read", "Schedule read key required");
        return Response.jsonUnsafe(
          yield* readScheduleDirect(body.key, body.input, yield* docTargetFromHeaders(req.headers)),
        );
      }),
    ),
  );

  const declaredHttp = productHttp.map(({ route: r, run }) => {
    const door = requireHostMount(r.method, r.path, "Reading");
    return HttpRouter.add(
      door.method,
      door.path,
      answered((req) =>
        Effect.gen(function* () {
          const url = new URL(req.url, "http://host");
          const body = req.method === "GET" || req.method === "HEAD" ? undefined : yield* req.json;
          const { bridgeSessionId, documentKey } = yield* Effect.try({
            try: () => readSessionScope(req.headers),
            catch: (error) => invalid(r.path, said(error)),
          });
          const value = yield* run(
            {
              body,
              query: url.searchParams,
              session: bridgeSessionId,
              documentKey: (documentKey && documentKeySchema.parse(documentKey)) || undefined,
            },
            offer,
          );
          return Response.isHttpServerResponse(value) ? value : Response.jsonUnsafe(value ?? null);
        }),
      ),
    );
  });

  const executeRead = runReadOperation(aps, composition.pointers, offer, kept);
  const serviceContext = yield* Effect.context<
    | Exclude<Effect.Services<ReturnType<typeof executeRead>>, import("@pe/host-core").FeedDeps>
    | ActionJournal
    | RunRegistry
    | HomeRead
    | WorkRead
  >();
  const callRead = (input: ReadCallInput) =>
    executeRead(input).pipe(
      Effect.provide(FeedDepsNoopLayer),
      Effect.provideContext(serviceContext),
    );
  const tryHeader = <A>(key: string, f: () => A) =>
    Effect.try({ try: f, catch: (e) => invalid(key, said(e)) });
  const callDoor = Effect.fn("Call.operation")(function* (
    req: HttpServerRequest.HttpServerRequest,
  ) {
    const held = historyHeaders(req.headers);
    const identity = yield* RequestIdentity;
    yield* Effect.annotateCurrentSpan({
      origin: req.headers[HOST_RPC_ORIGIN_HEADER]?.trim() || "unknown",
      originClass: originClass(identity.caller),
    });
    const { key, request } = yield* callBody(req);
    // Named before any header is read: a host-owned native has no public door at all.
    if (isHostOwnedNative(key))
      return yield* refuse("native.host-owned", 404, hostOwnedNativeMessage(key));
    // A viewed point admits only its declared point reads; live native reads and every write stay
    // closed. The point travels on, never stripped.
    if (held.point !== null && !Object.hasOwn(pointReadEntries, key))
      return yield* historyReadOnly();
    // History's caller rule (`/pe/history`, `/pe/alternatives`) for every door onto design
    // history: a held point, or points and alternatives named in the body.
    if (held.point !== null || LOCAL_HISTORY_BODY_KEYS.has(key))
      yield* localHistory(identity.caller).pipe(
        Effect.mapError((e) => refuse(e.problem, e.status, e.message)),
      );
    const point = held.point ?? undefined;
    const tsOnly = isTsOnlyOperationKey(key);
    const scope = tsOnly ? yield* tryHeader(key, () => readSessionScope(req.headers)) : {};
    const named =
      (!tsOnly && !Object.hasOwn(productLocal, key)) || targetedRead(key)
        ? yield* tryHeader(key, () => readExecutionTarget(req.headers, "native"))
        : undefined;
    const { value, target } = yield* callRead({
      key,
      request,
      point,
      held: held.point !== null,
      scope,
      named,
      identity,
    });
    return target
      ? Response.jsonUnsafe(value, {
          headers: {
            ...resolvedTargetHeaders(target),
            "x-pe-native-request-id": identity.requestId,
          },
        })
      : Response.jsonUnsafe(value);
  });
  const owners = {
    executeCommand: (
      admission: ActionAdmission,
      identity: RequestIdentityValue,
      options?: Parameters<CommandRuntime["execute"]>[2],
    ): Effect.Effect<ActionReceipt, Refused> =>
      Effect.flatMap(writer(identity), (by) => commandRuntime.execute(admission, by, options)).pipe(
        Effect.provide(FeedDepsNoopLayer),
        Effect.provideContext(serviceContext),
      ),
    callRead,
    cancelNativeOp: (requestId: string, identity: RequestIdentityValue) =>
      writer(identity).pipe(
        Effect.andThen(fleet.cancel(requestId)),
        Effect.as({
          cancelled: true,
          requestId,
          message: `Signalled cancellation for '${requestId}'.`,
        }),
        Effect.provideContext(serviceContext),
      ),
    readFamily: readFamilyDirect,
    readSchedule: readScheduleDirect,
  };

  const declaredHttpLayer = declaredHttp.reduce<Layer.Layer<never, never, HttpRouter.HttpRouter>>(
    (acc, layer) => Layer.merge(acc, layer),
    Layer.empty as Layer.Layer<never, never, HttpRouter.HttpRouter>,
  );

  return {
    owners,
    routes: Layer.mergeAll(
      route("operation.call", "Command", callDoor),
      route("actions.admit", "Command", actionsAdmit(commandRuntime)),
      route("actions.read", "Reading", actionsRead),
      route("action.cancel", "Act", actionCancel),
      blobUploadRoute,
      familiesReadings,
      familyReadings,
      scheduleReadings,
      declaredHttpLayer,
    ),
  };
});

export type CallRouteOwners = Effect.Success<ReturnType<typeof makeCallRoute>>["owners"];
