/**
 * Live host read owner: wires `POST /pe/reads/value`, `work.get`, `History` (`?at=`),
 * retained/native calls, and live home/settings watches without the retired ADR 0031
 * input-recording/replay stack or `POST /pe/reading`.
 */
import {
  addressSchema,
  bindWork,
  canonicalRouteInput,
  documentKeySchema,
  documentRequestSchema,
  executionTargetSchema,
  historyPoseSchema,
  NATIVE_BODY_VERSION_HEADER,
  sameAddress,
  statelessReadRequest,
  type DocumentKey,
  type SettingTier,
} from "@pe/host-contracts/agent";
import { productPathNames } from "@pe/host-contracts/contracts";
import { hostOpSafety } from "@pe/host-contracts/generated";
import { sha256Hex } from "@pe/host-core";
import { RevitBridge } from "@pe/host-internal/bridge";
import { HomeFiles, isProductHome } from "@pe/host-internal/home-files";
import { HostNativeRead, type NativeReadInput } from "@pe/host-internal/native-read";
import { settingsFile } from "@pe/host-internal/read-graph";
import { InvalidRead } from "@pe/host-internal/read-errors";
import type {
  DoorFailure,
  NativeAnswer,
  RequestIdentity as RequestIdentityKey,
} from "@pe/host-internal/request-contracts";
import { RequestIdentity } from "@pe/host-internal/request-identity";
import { readSettingTiers } from "@pe/host-internal/settings-files";
import {
  CaptureStore,
  RetainedReadings,
  retainedReadingOf,
  retainedReadings,
} from "@pe/host-internal/sqlite";
import { resourceReadingSchema } from "@pe/product-catalog/contracts";
import { createRouteRegistrations } from "@pe/product-catalog/node/routes";
import {
  RouteWorkspace,
  type ClockStamp,
  type RouteDocumentStore,
  type WorkReadContext,
} from "@pe/runtime";
import { Context, Effect, Layer, Option, type Schema } from "effect";
import { HttpRouter, HttpServerResponse } from "effect/http";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { z } from "zod";
import { nativeReadResolveRoute, replayOperationCall, retainedNativeRead } from "./call-route.ts";
import { PictureCaptureStore } from "./captures-route.ts";
import {
  contentFirmHome,
  contentHomes,
  contentRootsReady,
  observeContentRoots,
} from "./content-roots.ts";
import { currentCaller, workActorOf } from "./control.ts";
import { HostDocumentMarks } from "./document-marks.ts";
import { runPods } from "./family-actions.ts";
import { publishDepFacts } from "./feed.ts";
import { hostOffer, hostState, hostWorkStore } from "./host-ownership.ts";
import { httpProblems } from "./http-problems.ts";
import { HostInputContext } from "./input-context.ts";
import { desktopRhvacRunnerLayer } from "./local/contributions.ts";
import { readLocal } from "./local-inputs.ts";
import { hostMachineClock } from "./machine.ts";
import { nativeOutputLayer } from "./native-output.ts";
import { admitNativeCaller } from "./native-read-policy.ts";
import { guardedNativeRead, liveNativeRecipe } from "./native-read-root.ts";
import { recordedPeRoutes, type HostWork, type PeInvocationFactory } from "./pe-routes.ts";
import { hostNativeReadFor } from "./recorded-native-read.ts";
import {
  capturedWorkReads,
  recordedWorkSource,
  workReadContext,
  type WorkInputRunner,
} from "./work-inputs.ts";
import { productFiles } from "./product-executors.generated.ts";
import { depClock, readDoor, type ReadLane } from "./reads/door.ts";
import { History, localHistory } from "./reads/history.ts";
import { inputPort, type ReadSources } from "./reads/inputs.ts";
import { graphRoute, graphRouteIds, registeredReads } from "./reads/routes.ts";
import { peaSessionPort } from "./reads/shell-timeline.ts";
import { hostTimeline } from "./reads/work-timeline.ts";
import { ActionJournalService, HostFactsService } from "./receipt-services.ts";
import { ResourceConnectionOwner } from "./request-services.ts";
import type { ResourceObserver } from "./resource-adapters.ts";
import { HostSessionInventory } from "./session-inventory.ts";
import { staticSpaLayer } from "./static-spa.ts";
import { onSettingWritten, watchSettingTiers } from "./tiered-settings.ts";

const recordingCoverage = Effect.fail(
  new InvalidRead({
    message: "Recording replay is retired; use live host or ?at= checkpoints",
    status: 409,
    problem: "recording.coverage",
  }),
);

export const historicalRoutes = (inputs: HostInputContext["Service"], webRoot: string | null) =>
  Layer.unwrap(
    Effect.gen(function* () {
      if (inputs.lane.kind !== "recording") {
        return staticSpaLayer(webRoot, recordingCoverage);
      }
      const recordingStore = inputs.lane.recordingStore;
      const workspace = new RouteWorkspace({
        publicationActor: () => workActorOf(currentCaller()),
        registrations: createRouteRegistrations(),
        recorded: recordedWorkSource(recordingStore),
      });
      yield* Effect.promise(() => workspace.ready);
      const services = yield* Layer.build(
        guardedNativeRead().pipe(
          Layer.provide(hostNativeReadFor(inputs.lane, liveNativeRecipe)),
          Layer.provide(Layer.succeed(HostInputContext, inputs)),
        ),
      );
      const ctx = Context.add(services, HostInputContext, inputs);
      const denied = () => recordingCoverage;
      // Preserve sibling `work-inputs.ts` export reachability until `w2-cache-and-history` deletes it.
      void (capturedWorkReads as unknown);
      void (workReadContext as unknown);
      type _KeepWorkInputRunner = WorkInputRunner;
      void (null as _KeepWorkInputRunner | null);
      return Layer.mergeAll(
        recordedPeRoutes(
          { workspace, registrations: createRouteRegistrations() },
          async () => ({}),
          inputs,
        ),
        nativeReadResolveRoute,
        replayOperationCall(denied, denied),
        staticSpaLayer(webRoot, recordingCoverage),
      ).pipe(
        HttpRouter.provideRequest(Layer.succeedContext(ctx)),
        Layer.provide(Layer.succeedContext(ctx)),
      );
    }),
  ).pipe(Layer.provide(httpProblems));

/** One live host input/read graph over `POST /pe/reads/value` and `History` (`?at=`). */
export const makeReadOwner = Effect.fn("Reads.compose")(function* (
  inputs: HostInputContext["Service"],
  options: {
    readonly live?: {
      owner: RetainedReadings;
      native: Layer.Layer<HostNativeRead>;
      files: Layer.Layer<HomeFiles>;
      marks: Layer.Layer<HostDocumentMarks>;
      inventory: Layer.Layer<HostSessionInventory>;
    };
    readonly store?: RouteDocumentStore;
    readonly initialize?: (workspace: RouteWorkspace) => Promise<void>;
    readonly registrations?: HostWork["registrations"];
    readonly pointers?: HostWork["pointers"];
    /** The Machine's InputClock; the host's own owner unless a test drives one. */
    readonly machine?: (stamped: (clock: ClockStamp) => void) => () => void;
    /** Timeout for one `host.resource` snapshot wait (defaults to 30s). */
    readonly resourceTimeoutMs?: number;
  } = {},
) {
  const runtime = yield* Effect.context<never>();
  const bridge = Option.getOrUndefined(Context.getOption(runtime, RevitBridge));
  const lane = inputs.lane;
  if (lane.kind !== "live")
    return yield* Effect.die(Error(`Unsupported host input lane '${lane.kind}'`));
  const live = options.live;
  if (!live || !options.store)
    return yield* Effect.die(Error("Live input graph needs its real live inputs and Work store"));

  const writer = lane.captureStore;
  const historyReader = lane.captureStore ?? lane.historyReader;
  const store = yield* Effect.serviceOption(CaptureStore);
  const captureStore = () =>
    Option.getOrThrowWith(store, () => Error("Observation store is unavailable"));
  const pictureService = yield* Effect.serviceOption(PictureCaptureStore);
  const pictures = Option.isSome(pictureService)
    ? pictureService.value
    : yield* PictureCaptureStore.pipe(Effect.provide(PictureCaptureStore.layer()));

  const services = yield* Layer.build(
    Layer.mergeAll(
      guardedNativeRead().pipe(
        Layer.provide(nativeOutputLayer(pictures).pipe(Layer.provide(live.native))),
        Layer.provide(Layer.succeed(HostInputContext, inputs)),
      ),
      live.files,
      live.marks,
      live.inventory,
      desktopRhvacRunnerLayer(),
    ),
  );
  const provided = Context.merge(runtime, services);
  const run = <A, E>(effect: Effect.Effect<A, E, any>) =>
    runPods({}, Effect.provide(effect, provided));

  const registrations = options.registrations ?? createRouteRegistrations();
  const workspace = new RouteWorkspace({
    publicationActor: () => workActorOf(currentCaller()),
    registrations,
    store: options.store,
    authorizeMutation: (verb) => {
      const refusal = inputs.check({ kind: "work", verb });
      if (refusal) throw refusal;
    },
  });
  yield* Effect.promise(() => workspace.ready);
  if (options.initialize) yield* Effect.promise(() => options.initialize!(workspace));

  const owner = live.owner;
  const files = Context.get(services, HomeFiles);
  const marks = Context.get(services, HostDocumentMarks);
  const inventory = Context.get(services, HostSessionInventory);
  const timelineJournal = Option.getOrUndefined(yield* Effect.serviceOption(ActionJournalService));
  const shellLog = Option.getOrUndefined(yield* Effect.serviceOption(HostFactsService));

  // Only a committed fact moves a read (Seam 2): its seq is each input's revision.
  const clock = depClock(shellLog);
  yield* Effect.addFinalizer(() => Effect.sync(clock.close));

  const history = writer
    ? new History(writer, run, writer, clock.moved)
    : historyReader
      ? new History(historyReader, run)
      : undefined;
  if (history) {
    const journal = yield* Effect.serviceOption(ActionJournalService);
    const stop =
      writer && Option.isSome(journal)
        ? journal.value.subscribe({ kinds: ["action"] }, (receipt) => {
            if (receipt.body.kind !== "action") return;
            const row = receipt.body.value;
            if (
              row.state === "succeeded" &&
              row.target.kind === "document" &&
              row.steps.some(
                (s) =>
                  s.state === "succeeded" &&
                  (s.kind !== "native" ||
                    s.transport !== "bridge" ||
                    !s.touched ||
                    ["wrote", "unauthorized", "unknown", "restoreFailed"].includes(s.touched.kind)),
              )
            )
              history.afterWrite(row.target.key, row.id);
          })
        : () => {};
    yield* Effect.addFinalizer(() =>
      Effect.promise(async () => {
        stop();
        await history.close();
      }),
    );
  }

  const peaSessions = peaSessionPort();
  const tierEdits = new Set<(tier: SettingTier, owner: string) => void>();
  const settingWatches = watchSettingTiers((tier, settingOwner) => {
    for (const edited of tierEdits) edited(tier, settingOwner);
  });
  yield* Effect.addFinalizer(() => Effect.sync(() => settingWatches.close()));

  const depFacts =
    shellLog &&
    publishDepFacts(shellLog, {
      files: files.subscribe,
      settings: (changed) => {
        tierEdits.add(changed);
        const stopWrites = onSettingWritten(({ tier, owner: settingOwner }) =>
          changed(tier, settingOwner),
        );
        return () => {
          tierEdits.delete(changed);
          stopWrites();
        };
      },
      peaSessions: peaSessions.subscribe,
      machine: options.machine ?? hostMachineClock,
    });
  if (depFacts) yield* Effect.addFinalizer(() => Effect.sync(depFacts.close));

  const door = readDoor({ last: () => shellLog?.last ?? 0, raced: () => depFacts?.raced() });

  const asset = (sha: string) => {
    if (!/^[0-9a-f]{64}$/.test(sha)) throw Error("Invalid capture hash");
    return Effect.tryPromise({
      try: async () => {
        const bytes = await pictures.blob(sha);
        if (!bytes || sha256Hex(bytes) !== sha)
          throw Error(`Capture ${sha} has no valid retained PNG`);
        return bytes;
      },
      catch: (error) =>
        new InvalidRead({
          message: String(error),
          status: 404,
          problem: "capture.missing",
        }),
    });
  };

  const invocation: PeInvocationFactory = async (request, web, fallback, matched) => {
    if (![...graphRouteIds, "work.get"].includes(matched.id)) return {};
    const identity = Context.get(request, RequestIdentity);
    const connectionOwner = Option.getOrNull(Context.getOption(request, ResourceConnectionOwner));
    const admitted = Context.add(provided, RequestIdentity, identity);
    const invoke = <A, E>(effect: Effect.Effect<A, E, RequestIdentityKey | HostNativeRead>) =>
      runPods({}, Effect.provide(effect, admitted));

    const timeline = timelineJournal
      ? hostTimeline(workspace, timelineJournal, async () => {
          const result = await invoke(inventory.list());
          return result.sessions.flatMap((session) =>
            session.connected
              ? (session.openDocuments ?? []).flatMap((document) => {
                  const key = documentKeySchema.safeParse(document.key).data;
                  return key
                    ? [
                        {
                          key,
                          session: session.sessionId,
                          fence: document.fence ?? null,
                          address: addressSchema.nullable().parse(document.address ?? null),
                          projectHome: document.projectHome,
                        },
                      ]
                    : [];
                })
              : [],
          );
        })
      : undefined;

    const input = matched.input;
    const graphInput = graphRouteIds.includes(matched.id)
      ? statelessReadRequest.parse(input.body)
      : null;
    const at = web.headers.get("x-pe-history-point");
    const saved = Boolean(at && web.headers.get("x-pe-history-compare") !== "now");
    const targetField = z
      .object({ target: documentRequestSchema })
      .safeParse(graphInput?.args).data;
    const readKey = targetField?.target.key;

    const requestedDocument = readKey
      ? await (async () => {
          if (saved && at) {
            localHistory(identity.caller);
            const point = await history?.get(at);
            if (point?.document !== readKey)
              throw new InvalidRead({
                message: "History point belongs to another document",
                status: 409,
                problem: "history.unavailable",
              });
            return readKey;
          }
          const rows = bridge
            ? (await invoke(bridge.list)).flatMap((session) =>
                session.connected && session.sessionId
                  ? (session.state?.openDocuments ?? []).map((doc) => ({
                      session: session.sessionId,
                      doc,
                    }))
                  : [],
              )
            : (await invoke(inventory.list())).sessions.flatMap((session) =>
                session.connected
                  ? (session.openDocuments ?? []).map((doc) => ({
                      session: session.sessionId,
                      doc,
                    }))
                  : [],
              );
          const matches = rows.filter(({ doc }) => doc.key === readKey);
          const [found] = matches;
          if (matches.length !== 1 || !found?.session) {
            const problem = matches.length > 1 ? "ambiguous" : "document-closed";
            throw new InvalidRead({ message: problem, status: 409, problem });
          }
          return readKey;
        })()
      : undefined;

    const graph = graphInput
      ? graphRoute(
          matched.id,
          graphInput,
          undefined,
          identity.caller.kind === "pea"
            ? "pea"
            : identity.caller.kind === "human"
              ? "human"
              : null,
          requestedDocument,
        )
      : null;

    const rawArgs = graph?.args;
    const rawTarget =
      rawArgs && typeof rawArgs === "object" && "target" in rawArgs ? rawArgs.target : undefined;
    const target = executionTargetSchema.safeParse(rawTarget);
    const document = documentKeySchema.safeParse(
      target.data?.kind === "document" ? target.data.key : rawTarget,
    ).data;

    if (saved && at && graph) {
      return {
        readGraph: async () => {
          localHistory(identity.caller);
          if (!history)
            throw new InvalidRead({
              message: "History storage is unavailable",
              status: 409,
              problem: "history.unavailable",
            });
          const pose = historyPoseSchema.parse(
            JSON.parse(decodeURIComponent(web.headers.get("x-pe-history-page") ?? "")),
          );
          return history.publication(at, pose.instance, graph.name, graph.key);
        },
      };
    }

    const productFile = async (
      { run: runFile, emits }: (typeof productFiles)[string],
      args: unknown,
    ) => {
      const host = {
        deps: hostOffer(captureStore(), files),
        document: (docTarget: DocumentKey) => invoke(inventory.document(docTarget)),
        sessions: () => invoke(inventory.list()),
      };
      if (!emits) return runFile(args, host);
      const { target: docTarget } = z.object({ target: documentKeySchema }).parse(args);
      const address = async () => (await host.document(docTarget)).address;
      const before = await address();
      const kept = await invoke(
        host.deps.captures.kept.of(emits.kind, emits.schema).refresh(
          docTarget,
          Effect.tryPromise({
            try: async () => {
              const capture = await runFile(args, host);
              if (typeof capture !== "object" || capture === null)
                throw Error(`The host file ${emits.kind} returned nothing to keep`);
              return { capture };
            },
            catch: (error) => error,
          }),
          Effect.promise(async () => {
            const now = await address();
            return !!before && !!now && sameAddress(now, before);
          }),
        ),
      );
      return kept.capture;
    };

    const makeSources = (flightSignal?: AbortSignal): ReadSources => {
      const documents = new Map<string, ReturnType<typeof inventory.document>>();
      const documentRead: typeof inventory.document = (ref) =>
        Effect.gen(function* () {
          let read = documents.get(ref);
          if (!read) {
            read = yield* Effect.cached(inventory.document(ref));
            documents.set(ref, read);
          }
          return yield* read;
        });
      const documentOf = (ref: DocumentKey) => invoke(documentRead(ref));
      return {
        file: async (name, args) => {
          if (name === "firm") return invoke(files.firm(String(args)));
          if (isProductHome(name)) {
            const ref = args ? documentKeySchema.parse(args) : null;
            const pointer = ref ? (await documentOf(ref)).projectHome : null;
            return invoke(files.home(name, pointer));
          }
          if (name === "capture") {
            await invoke(asset(String(args)));
            return String(args);
          }
          if (Object.hasOwn(productFiles, name)) return productFile(productFiles[name]!, args);
          if (name === "settings") {
            const { owner: settingOwner, target: docTarget } = settingsFile.input.parse(args);
            const pointer = docTarget ? (await documentOf(docTarget)).projectHome : null;
            return settingWatches
              ? settingWatches.read(settingOwner, pointer)
              : readSettingTiers(settingOwner, pointer);
          }
          if (name.startsWith("local:")) return readLocal(name.slice(6), args);
          throw Error(`Unknown file input ${name}`);
        },
        workKey: async (ref, route) => bindWork(route, (await documentOf(ref)).key),
        resource: (resourceReq) => {
          if ((resourceReq as { kind: string }).kind === "inventory") {
            return invoke(inventory.list());
          }
          resourceReadingSchema.parse(resourceReq);
          return new Promise((resolve, reject) => {
            let settled = false;
            let stop = () => {};
            const timeoutMs = options.resourceTimeoutMs ?? 30_000;
            const onAbort = () =>
              finish(() =>
                reject(
                  flightSignal?.reason instanceof Error
                    ? flightSignal.reason
                    : new InvalidRead({
                        message: "Resource read was aborted.",
                        status: 499,
                        problem: "read.aborted",
                      }),
                ),
              );
            const timer = setTimeout(
              () =>
                finish(() =>
                  reject(
                    new InvalidRead({
                      message: `Resource read timed out after ${Math.round(timeoutMs / 1000)}s.`,
                      status: 504,
                      problem: "read.timeout",
                    }),
                  ),
                ),
              timeoutMs,
            );
            timer.unref?.();
            const finish = (cb: () => void) => {
              if (settled) return;
              settled = true;
              clearTimeout(timer);
              flightSignal?.removeEventListener("abort", onAbort);
              cb();
              stop();
            };
            if (flightSignal?.aborted) {
              onAbort();
              return;
            }
            flightSignal?.addEventListener("abort", onAbort, { once: true });
            stop = fallback(
              resourceReq as Parameters<ResourceObserver>[0],
              (frame) => {
                if (frame.kind === "snapshot") {
                  finish(() => resolve(frame.value));
                } else if (frame.kind === "failure") {
                  finish(() => reject(Error(frame.error)));
                }
              },
              0,
            );
            if (settled) stop();
          });
        },
        call: async (key, opInput, opTarget, version, _role, signal, demand, label, opened) => {
          const take = async <A, E>(
            effect: Effect.Effect<A, E, RequestIdentityKey | HostNativeRead>,
          ) => {
            const result = await runPods({}, Effect.provide(effect, admitted).pipe(Effect.result), {
              signal,
            });
            if (result._tag === "Failure") throw result.failure;
            return result.success;
          };
          const chosen = executionTargetSchema.parse(opTarget);
          const safety = hostOpSafety[key as keyof typeof hostOpSafety];
          if (!safety || (safety.effect !== "Read" && safety.effect !== "TransactRead"))
            throw Error(`Native leaf is not a catalog Read: ${key}`);
          const ref = chosen.kind === "document" ? chosen.key : null;
          const retainedBy = retainedReadingOf(key);
          if (!retainedBy) {
            const native = Context.get(services, HostNativeRead);
            const scope = ref
              ? { documentKey: ref }
              : chosen.kind === "session"
                ? { bridgeSessionId: chosen.session }
                : chosen.kind === "sdk-session"
                  ? { session: chosen.selection }
                  : {};
            const answer = await take(
              native.read({ key, input: opInput, scope, waitForRetirement: true, demand, label }),
            );
            const lifetime = answer.actualTarget.openDocumentLifetime;
            if ("key" in lifetime) opened?.(lifetime);
            return new Response(JSON.stringify(answer.value), {
              headers: {
                [NATIVE_BODY_VERSION_HEADER]: sha256Hex(canonicalRouteInput([answer.value])),
              },
            });
          }
          if (!ref) throw Error("Retained document read requires a document target");
          const scope =
            retainedBy.scope === "session"
              ? { bridgeSessionId: (await invoke(documentRead(ref))).session }
              : { documentKey: ref };
          return HttpServerResponse.toWeb(
            await take(
              retainedNativeRead(
                owner,
                { key, input: opInput, scope },
                { version },
                {
                  document: documentRead,
                  basis: undefined,
                  onRead: (act) => Effect.sync(() => opened?.(act)),
                },
              ),
            ),
          );
        },
      };
    };

    return {
      ...(graph
        ? {
            readGraph: async () => {
              const readLane: ReadLane = async (abort) => ({
                port: inputPort({
                  leaves: registeredReads.leaves,
                  timeline,
                  shellLog,
                  peaSessions,
                  source: makeSources(abort),
                  workspace,
                  marks,
                  run: invoke,
                  evaluation: randomUUID(),
                  origin: () => inputs.source,
                  revision: clock.revision,
                }),
              });
              const share = sha256Hex(
                canonicalRouteInput([graph.key, identity.caller, identity.scope]),
              );
              const { answer, value } = await door(
                share,
                graph.definition,
                graph.args,
                readLane,
                web.signal,
              );
              if (history && writer && document) {
                const row = await invoke(
                  inventory
                    .document(document)
                    .pipe(Effect.provideService(RequestIdentity, identity)),
                );
                const raw = web.headers.get("x-pe-history-page");
                const pose = raw
                  ? historyPoseSchema.parse(JSON.parse(decodeURIComponent(raw)))
                  : {
                      instance: graph.name,
                      route: graph.name.split(".")[0]!,
                      page: {},
                      href: `/${graph.name.split(".")[0]}`,
                    };
                history.enqueueRecord(
                  { read: graph.name, key: graph.key, inputs: value.inputs, answer },
                  pose,
                  row.key,
                );
              }
              return answer;
            },
          }
        : {}),
      document: (ref: DocumentKey) => invoke(inventory.document(ref)),
      resourceOwner: connectionOwner,
    };
  };

  const retainedCall = (
    raw: NativeReadInput,
    readOptions: { version?: string; refresh?: string },
    onRead?: Parameters<typeof retainedNativeRead>[3]["onRead"],
  ) =>
    Effect.gen(function* () {
      raw = { ...raw, scope: JSON.parse(JSON.stringify(raw.scope)) };
      const missing = inputs.check({ kind: "input", input: "document" });
      if (missing) return yield* missing;
      const selected = raw.scope.bridgeSessionId
        ? {
            ...raw.scope,
            bridgeSessionId: (yield* inventory.attachment(raw.scope.bridgeSessionId)).sessionId,
          }
        : raw.scope;
      const session = yield* inventory.session(selected);
      return yield* retainedNativeRead(
        owner,
        { ...raw, scope: { ...selected, bridgeSessionId: session.sessionId } },
        readOptions,
        { document: inventory.document, basis: undefined, onRead },
      ).pipe(Effect.provideService(HostNativeRead, Context.get(services, HostNativeRead)));
    });

  const commandReads: NonNullable<
    import("./command-executor.ts").CommandResources["workReads"]
  > = () => {
    const passthrough: WorkReadContext = { begin: () => ({ ok: true, carriage: undefined }) };
    return {
      read: (key, route) => workspace.read(key, route, passthrough),
      view: (key, route) => workspace.view(key, route, passthrough),
    };
  };

  const work = {
    workspace,
    registrations,
    pointers: options.pointers,
    peaSessions,
    reads: commandReads,
  };

  const nativeBody = Effect.fn("Reads.nativeBodyCapture")(function* (
    raw: NativeReadInput,
    read: Effect.Effect<
      NativeAnswer<Schema.Json>,
      DoorFailure,
      RequestIdentityKey | HostNativeRead
    >,
  ) {
    yield* admitNativeCaller(raw.key);
    const answer = yield* read.pipe(
      Effect.provideService(HostNativeRead, Context.get(services, HostNativeRead)),
    );
    return { answer };
  });

  const nativeCall = Effect.fn("Reads.nativeBody")(function* (raw: NativeReadInput) {
    const { answer } = yield* nativeBody(raw, Context.get(services, HostNativeRead).read(raw));
    return HttpServerResponse.jsonUnsafe(answer.value, {
      headers: { "x-pe-native-request-id": answer.nativeRequestId },
    });
  });

  return {
    work,
    invocation,
    retainedCall,
    nativeCall,
    nativeBody,
    services,
    history,
    asset,
  };
});

export type ReadOwnerOptions = NonNullable<Parameters<typeof makeReadOwner>[1]>;

export class ReadOwner extends Context.Service<
  ReadOwner,
  Effect.Success<ReturnType<typeof makeReadOwner>>
>()("pe/ReadOwner") {}

/** Built-in domain registration lives here; the HTTP kernel composes this module without route knowledge. */
export const builtinFileLayer = () =>
  HomeFiles.layer(hostState().home, {
    firm: () => {
      const root = contentFirmHome().root;
      return root && join(root, productPathNames.homeSettingsDirectoryName);
    },
    homes: contentHomes,
    ready: contentRootsReady,
    observeHomes: observeContentRoots,
  });

export const defaultReadOwner = (
  inputs: HostInputContext["Service"],
  options: Omit<ReadOwnerOptions, "live"> & {
    live?: Omit<NonNullable<ReadOwnerOptions["live"]>, "owner">;
  },
) =>
  Effect.gen(function* () {
    const live = options.live ?? {
      native: Layer.succeed(HostNativeRead, yield* HostNativeRead),
      files: Layer.succeed(HomeFiles, yield* HomeFiles),
      marks: Layer.succeed(HostDocumentMarks, yield* HostDocumentMarks),
      inventory: Layer.succeed(
        HostSessionInventory,
        yield* HostSessionInventory.pipe(Effect.provide(HostSessionInventory.layer)),
      ),
    };
    return yield* makeReadOwner(inputs, {
      ...options,
      store: options.store ?? hostWorkStore(),
      live: { ...live, owner: retainedReadings(yield* RevitBridge) },
    });
  });
