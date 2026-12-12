import {
  actionAdmissionSchema,
  blobUploadSchema,
  documentKeySchema,
  nativePrincipals,
  receiptsForWork,
  actionStatusSchema,
  sdkSessionSelectionSchema,
  workKeySchema,
  type ActionReceipt,
  type Caller,
  type ExecutionTarget,
} from "@pe/host-contracts/agent";
import type { CatalogReadKey } from "@pe/host-contracts/agent/handle";
import {
  HOST_RPC_BRIDGE_SESSION_HEADER,
  HOST_RPC_DOCUMENT_KEY_HEADER,
  HOST_RPC_ORIGIN_HEADER,
  HOST_RPC_SDK_SESSION_HEADER,
} from "@pe/host-contracts/contracts";
import type { TsOnlyOperationKey, TsOnlyRequest } from "@pe/host-contracts/operation-types";
import {
  ActionJournal,
  Refused,
  RequestIdentity,
  RevitFleet,
  RevitRead,
  writer,
  type FleetRoster,
  type RequestIdentityValue,
} from "@pe/host-core";
import { FeedDepsNoopLayer } from "@pe/host-core/reads";
import { readSettingTiers } from "@pe/host-internal/settings-files";
import { commandTool } from "@pe/product-catalog/actions";
import {
  isAnyOperationKey,
  isTsOnlyOperationKey,
  tsOnlyOperationSchemas,
} from "@pe/product-catalog/operations";
import { Effect, Layer, Option, Schema } from "effect";
import { HttpRouter, type HttpServerRequest, HttpServerResponse as Response } from "effect/http";
import { put as putBlob } from "./action-blobs.ts";
import { autodeskCall, makeAutodeskSignIn } from "./autodesk-sign-in.ts";
import { hostDoor, nativeDispatchDeclaration, operationDeclaration } from "./command-registry.ts";
import type { FamiliesReader } from "./families-reader.ts";
import {
  admitAnonymousCall,
  consentedRead,
  readsOnly,
  refusalHeaders,
  requireEligibleCaller,
} from "./gateway-catalog.ts";
import { HostInputContext } from "./input-context.ts";
import { getHostStatus, openShellPath, tailLogs } from "./local-ops.ts";
import { capturePackage } from "./packages.ts";
import {
  listPods,
  listRuns,
  readMember,
  resolvePodIdentity,
  saveMember,
  writeMember,
} from "./settings.ts";
import { pointerThread, type ThreadPointers } from "./thread-pointers.ts";
import { writeSettingTier } from "./tiered-settings.ts";

/*
 * The browser/CLI wire over `@pe/host-core` (ADR 0072): `POST /call { key, request? }`, the
 * `/actions` journal doors and blob staging. Every request runs under the door's
 * `RequestIdentity`; every write mints a `Writer` first, so a read-only identity (a paired client
 * person, a T3 client turn, an anonymous caller) is refused `auth.read-only` before anything runs.
 *
 * Not here any more (their owners were deleted by the K0 keystone; each awaits its slice):
 * retained native readings, recorded replay and `/native-read/resolve` (the retained read cache,
 * D4), product snapshot/local/http bodies and the Families, Family and Schedule reading doors
 * (product `Offer` and `CacheReadings`, D1). A key on one of those paths refuses, named, with
 * `notDispatched`; it never falls through to some other dispatch.
 */

const HISTORY_POINT_HEADER = "x-pe-history-point";

/** A refusal at a door: its status, its dotted code in `x-pe-refusal`, and never dispatched. */
const refusedResponse = (error: Refused) =>
  Response.jsonUnsafe(
    {
      error: error.message,
      message: error.message,
      refusal: { code: error.problem, reason: error.message },
      notDispatched: true,
    },
    { status: error.status, headers: refusalHeaders(error.problem) },
  );

const refuse = (problem: string, status: number, message: string) =>
  new Refused({ problem, status, message });

const historyReadOnly = () =>
  Response.jsonUnsafe(
    { error: { code: "history.read-only", message: "needs live Revit" } },
    { status: 409 },
  );

/** A failure's own words: a plain class's `String()` says [object Object]. */
const said = (error: unknown): string =>
  error !== null && typeof error === "object" && "message" in error
    ? String((error as { message: unknown }).message)
    : String(error);

const isRecord = (value: unknown): value is Record<string, unknown> =>
  Boolean(value) && typeof value === "object" && !Array.isArray(value);

/** Any failure as the `/call` problem body; a `Refused` keeps its own status and code. */
const problemResponse = (error: unknown) => {
  if (error instanceof Refused) return refusedResponse(error);
  const status =
    isRecord(error) && typeof error.status === "number" && error.status >= 400
      ? error.status
      : isRecord(error) && typeof error.statusCode === "number"
        ? error.statusCode
        : 500;
  return Response.jsonUnsafe(
    { kind: status < 500 ? "InvalidRequest" : "HostFailure", message: said(error), status },
    { status, headers: { "content-type": "application/problem+json" } },
  );
};

/** The Writer of this request, or its refusal: the one gate in front of every write here. */
const writerOf = (identity: RequestIdentityValue) => writer(identity);

/* ── Targets ─────────────────────────────────────────────────────────────────────────────── */

/** What the request's transport headers name (never its body): a document, a session, or none. */
function headerTarget(
  headers: Readonly<Record<string, string | undefined>>,
): ExecutionTarget | undefined {
  const rawKey = headers[HOST_RPC_DOCUMENT_KEY_HEADER];
  const session = headers[HOST_RPC_BRIDGE_SESSION_HEADER]?.trim() || undefined;
  if (rawKey) {
    const key = documentKeySchema.parse(decodeURIComponent(rawKey));
    return { kind: "document", key, ...(session ? { session } : {}) };
  }
  if (session) return { kind: "session", session };
  const sdk = headers[HOST_RPC_SDK_SESSION_HEADER];
  if (sdk)
    return { kind: "sdk-session", selection: sdkSessionSelectionSchema.parse(JSON.parse(sdk)) };
  return undefined;
}

/**
 * The target a native read runs on. A named target is taken as named (core resolves it against the
 * roster and refuses a closed or ambiguous one); an unnamed one is the sole connected session, or
 * nothing at all for a document read: there is no active-document fallback.
 */
function nativeTarget(
  needs: string,
  named: ExecutionTarget | undefined,
  roster: FleetRoster,
): ExecutionTarget {
  if (named) return named;
  if (needs !== "nothing" && needs !== "session")
    throw refuse(
      "read.target",
      409,
      "A matching exact open document lifetime is required; no active-document fallback",
    );
  const [only, ...more] = roster.sessions;
  if (!only) throw refuse("no-revit-session", 503, "No Revit session is connected.");
  if (more.length)
    throw refuse(
      "session-ambiguous",
      409,
      `More than one Revit session is connected; name one in '${HOST_RPC_BRIDGE_SESSION_HEADER}'.`,
    );
  return { kind: "session", session: only.sessionId };
}

/** What the call ran against, as headers: a tool card shows what was touched, not what was typed. */
function resolvedTargetHeaders(target: ExecutionTarget): Record<string, string> {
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

type LocalCall = {
  readonly request: unknown;
  readonly target: ExecutionTarget | undefined;
  readonly identity: RequestIdentityValue;
  readonly aps: ReturnType<typeof makeAutodeskSignIn>;
  readonly pointers: ThreadPointers | undefined;
};

/**
 * The homes a host-local call reads. Only the user and firm tiers are answerable here: a call that
 * names a document needs that document's project home, which no longer comes from a bridge
 * snapshot and is not yet read through `HomeRead` on this door, so it refuses rather than read the
 * wrong tiers.
 */
const homesOf = ({ target }: LocalCall) =>
  target?.kind === "document"
    ? Effect.fail(
        refuse(
          "home.project-unavailable",
          409,
          "A document's project home is not readable through /call yet; call without a document for the user and firm tiers.",
        ),
      )
    : Effect.succeed({} as { readonly pointer?: string | null });

const pointerOwner = (pointers: ThreadPointers | undefined) =>
  pointers
    ? Effect.succeed(pointers)
    : Effect.fail(refuse("pointers.unavailable", 409, "Pointers need this host's thread store."));

/** A host-local write: the caller's Writer first (read-only identities refuse here). */
const writes = <A, E, R>({ identity }: LocalCall, run: Effect.Effect<A, E, R>) =>
  Effect.flatMap(writerOf(identity), () => run);

const rosterStatus = Effect.gen(function* () {
  const roster = yield* (yield* RevitFleet).roster;
  return yield* getHostStatus({
    connected: roster.sessions.length > 0,
    runtimeMatch: roster.complete ? "verified" : "unknown",
  });
});

const sessionRows = Effect.gen(function* () {
  const roster = yield* (yield* RevitFleet).roster;
  return {
    complete: roster.complete,
    sessions: roster.sessions.map((session) => ({
      ...session,
      documents: roster.documents
        .filter((document) => document.sessionId === session.sessionId)
        .map(({ act, title, isActive, changeRevision }) => ({
          key: act.key,
          fence: act.fence,
          title,
          isActive,
          changeRevision,
        })),
    })),
  };
});

const localEntries = {
  "pointers.point": (call: LocalCall) =>
    writes(
      call,
      Effect.gen(function* () {
        const input = yield* decodeRequest("pointers.point", call.request);
        return (yield* pointerOwner(call.pointers)).point(
          pointerThread(call.identity.caller, undefined),
          input,
        );
      }),
    ),
  "pointers.list": (call: LocalCall) =>
    Effect.gen(function* () {
      const input = yield* decodeRequest("pointers.list", call.request);
      return (yield* pointerOwner(call.pointers)).read(
        pointerThread(call.identity.caller, input.thread),
      );
    }),
  "pointers.dismiss": (call: LocalCall) =>
    writes(
      call,
      Effect.gen(function* () {
        const input = yield* decodeRequest("pointers.dismiss", call.request);
        return (yield* pointerOwner(call.pointers)).dismiss(
          pointerThread(call.identity.caller, input.thread),
          input.id,
        );
      }),
    ),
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
  "logs.tail": (call: LocalCall) =>
    Effect.flatMap(decodeRequest("logs.tail", call.request), tailLogs),
  "host.shell.open": (call: LocalCall) =>
    writes(
      call,
      Effect.flatMap(decodeRequest("host.shell.open", call.request), (input) =>
        openShellPath(input),
      ),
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
  "settings.tiers.write": (call: LocalCall) =>
    writes(
      call,
      Effect.gen(function* () {
        const input = yield* decodeRequest("settings.tiers.write", call.request);
        if (input.tier === "project")
          return yield* refuse(
            "home.project-unavailable",
            409,
            "Project settings are written through the project's home, not /call.",
          );
        const wrote = yield* Effect.tryPromise({
          try: () => writeSettingTier(input, { pointer: undefined, caller: call.identity.caller }),
          catch: (error) => refuse("settings.write", 500, said(error)),
        });
        if (!wrote.ok) return yield* refuse("settings.write", wrote.status, wrote.message);
        const { ok: _ok, ...written } = wrote;
        return written;
      }),
    ),
  "pod.member.read": (call: LocalCall) =>
    Effect.gen(function* () {
      return yield* readMember(
        yield* decodeRequest("pod.member.read", call.request),
        yield* homesOf(call),
      );
    }),
  "pod.member.write": (call: LocalCall) =>
    writes(
      call,
      Effect.gen(function* () {
        return yield* writeMember(
          yield* decodeRequest("pod.member.write", call.request),
          yield* homesOf(call),
        );
      }),
    ),
  "pod.member.save": (call: LocalCall) =>
    writes(
      call,
      Effect.gen(function* () {
        return yield* saveMember(
          yield* decodeRequest("pod.member.save", call.request),
          yield* homesOf(call),
        );
      }),
    ),
  "aps.auth.status": (call: LocalCall) =>
    Effect.flatMap(decodeRequest("aps.auth.status", call.request), (input) =>
      autodeskCall(() => call.aps.status(input)),
    ),
  "aps.auth.login": (call: LocalCall) =>
    writes(
      call,
      Effect.flatMap(decodeRequest("aps.auth.login", call.request), (input) =>
        autodeskCall(() => call.aps.login(input)),
      ),
    ),
  "aps.auth.logout": (call: LocalCall) => writes(call, autodeskCall(call.aps.logout)),
  "aps.auth.token": (call: LocalCall) =>
    Effect.flatMap(decodeRequest("aps.auth.token", call.request), (input) =>
      autodeskCall(() => call.aps.token(input)),
    ),
} satisfies Partial<
  Record<TsOnlyOperationKey, (call: LocalCall) => Effect.Effect<unknown, unknown, unknown>>
>;

const hasLocalEntry = (key: string): key is keyof typeof localEntries =>
  Object.hasOwn(localEntries, key);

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
    const inputs = Option.getOrUndefined(yield* Effect.serviceOption(HostInputContext));
    const refusal = inputs?.check({ kind: "native", key: body.key });
    if (refusal) return yield* refusal;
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
    const target = nativeTarget(needs, named, roster);
    const answer = yield* (yield* RevitRead)
      .native(key as CatalogReadKey, { request: (request ?? {}) as never, target })
      .pipe(Effect.provide(FeedDepsNoopLayer));
    return { value: answer.body as unknown, target };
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
    const by = yield* writerOf(identity);
    const admitted = yield* journal.admit(
      actionAdmissionSchema.parse({
        id: identity.requestId,
        key,
        target,
        input: isRecord(request) ? request : {},
      }),
      by,
    );
    const settled = admitted.state === "running" ? yield* journal.wait(admitted.id) : admitted;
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

const callHandler = (
  aps: ReturnType<typeof makeAutodeskSignIn>,
  pointers: ThreadPointers | undefined,
) =>
  Effect.fn("Call.operation")(function* (req: HttpServerRequest.HttpServerRequest) {
    if (req.headers[HISTORY_POINT_HEADER]) return historyReadOnly();
    const identity = yield* RequestIdentity;
    const { caller } = identity;
    // Lenient by ruling (queue-provenance §1): origin is attribution, not authorization.
    yield* Effect.annotateCurrentSpan({
      origin: req.headers[HOST_RPC_ORIGIN_HEADER]?.trim() || "unknown",
      originClass: originClass(caller),
    });
    const { key, request } = yield* callBody(req);
    if (key.startsWith("pod.") && !isAnyOperationKey(key))
      return yield* refuse("permission.undeclared", 403, `Pod query has no admitted route: ${key}`);
    yield* Effect.try({
      try: () => admitAnonymousCall(caller, key),
      catch: (error) => error,
    });
    const entry = operationDeclaration(key) ?? {};
    const named = yield* Effect.try({
      try: () => headerTarget(req.headers),
      catch: (error) => invalid(key, said(error)),
    });

    if (isTsOnlyOperationKey(key)) {
      if (!hasLocalEntry(key))
        return yield* refuse(
          "operation.not-local",
          409,
          `${key} has no host-local body on /call; submit it to /actions.`,
        );
      const value = yield* localEntries[key]({ request, target: named, identity, aps, pointers });
      return Response.jsonUnsafe(value ?? null);
    }

    if (entry.saved || entry.snapshot)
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
    const result = reads
      ? yield* nativeRead(key, native.needs, request, named)
      : entry.script &&
          consentedRead(caller, key, request, named?.kind === "document" ? named : undefined)
        ? yield* readOnlyScript(identity, key, request, named)
        : yield* refuse(
            "operation.mutation",
            409,
            "Submit the original exact admission to /actions; raw mutation dispatch is retired",
          );
    return Response.jsonUnsafe(result.value ?? null, {
      headers: {
        ...resolvedTargetHeaders(result.target),
        "x-pe-native-request-id": identity.requestId,
      },
    });
  });

/* ── /actions ────────────────────────────────────────────────────────────────────────────── */

const actionsAdmit = Effect.fn("Actions.admit")(function* (
  req: HttpServerRequest.HttpServerRequest,
) {
  if (req.headers[HISTORY_POINT_HEADER]) return historyReadOnly();
  const identity = yield* RequestIdentity;
  const body = yield* req.json;
  const admission = yield* Effect.try({
    try: () => actionAdmissionSchema.parse(body),
    catch: (error) => invalid("actions.admit", said(error)),
  });
  // A read-only identity never reaches the journal; a Writer proves it was not read-only.
  const by = yield* writerOf(identity);
  const row = yield* (yield* ActionJournal).admit(admission, by);
  return Response.jsonUnsafe(row, { status: row.state === "running" ? 202 : 200 });
});

const WAIT_MAX_MS = 30_000;

const actionsRead = Effect.fn("Actions.read")(function* (req: HttpServerRequest.HttpServerRequest) {
  const journal = yield* ActionJournal;
  const query = new URL(req.url, "http://host").searchParams;
  // Receipts are matched by document key, so they still answer after a reopen (ADR 0060).
  const named = headerTarget(req.headers);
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
  if (req.headers[HISTORY_POINT_HEADER]) return historyReadOnly();
  const identity = yield* RequestIdentity;
  const body = yield* req.json;
  if (!isRecord(body) || typeof body.id !== "string")
    return yield* invalid("action.cancel", "An original action ID is required");
  const journal = yield* ActionJournal;
  // Only a receipt this caller may see can be stopped by it.
  const [visible] = yield* journal.read({ id: body.id });
  if (!visible)
    return yield* refuse("action.unknown", 404, `Action '${body.id}' has no admitted receipt`);
  const { receipt, signalled } = yield* journal.cancel(body.id, yield* writerOf(identity));
  // 202: a cancel reached a running native request; 200: settled, nothing was signalled to Revit.
  return Response.jsonUnsafe(receipt, { status: signalled ? 202 : 200 });
});

const blobUpload = Effect.fn("Blobs.put")(function* (req: HttpServerRequest.HttpServerRequest) {
  if (req.headers[HISTORY_POINT_HEADER])
    return Response.jsonUnsafe({ error: "History is read-only" }, { status: 409 });
  const identity = yield* RequestIdentity;
  if (identity.caller.kind !== "human" && identity.caller.kind !== "pea")
    return yield* refuse("upload.caller", 403, "Upload requires a human or Pea caller");
  // A read-only session, or a stopped or ended Pea turn, stages nothing (ADR 0038).
  yield* writerOf(identity);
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

/**
 * The `/call`, `/actions` and blob doors. The leading two arguments are the retired capture store
 * and action dependencies; compositions still pass `undefined` for them until K1 drops them.
 */
export const makeCallRoute = Effect.fn("makeCallRoute")(function* (
  _captures?: undefined,
  _actionDeps?: undefined,
  composition?: {
    readonly origin?: () => string;
    /** The Families reader the host's layer built; its reading doors await the D1 cutover. */
    readonly families?: FamiliesReader["Service"];
    /** Pointer ops use this thread pointer store. */
    readonly pointers?: ThreadPointers;
  },
) {
  if (process.env.PE_TOOLS_CALL_FORWARD?.trim().replace(/\/$/, ""))
    return yield* Effect.die(
      Error("Host forwarding is disabled: execution requires this runtime's own host and Revit."),
    );
  const aps = makeAutodeskSignIn();
  yield* Effect.addFinalizer(() => Effect.sync(aps.close));
  return Layer.mergeAll(
    route("operation.call", "Command", callHandler(aps, composition?.pointers)),
    route("actions.admit", "Command", actionsAdmit),
    route("actions.read", "Reading", actionsRead),
    route("action.cancel", "Act", actionCancel),
    route("blobs.put", "File", blobUpload),
  );
});
