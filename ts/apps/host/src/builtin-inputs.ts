import { requireHostMount } from "./command-registry.ts";
import {
  documentKeySchema,
  documentRequestSchema,
  valueReadRequest,
} from "@pe/host-contracts/agent";
import { resourceReadingSchema } from "@pe/mcps/product-contracts";
import { currentCaller, workActorOf } from "./control.ts";
import {
  contentHomes,
  contentRootsReady,
  contentFirmHome,
  observeContentRoots,
} from "./content-roots.ts";
import { productPathNames } from "@pe/host-contracts/contracts";
import { join } from "node:path";
import { admitNativeCaller } from "./native-read-policy.ts";
import { captureInput, replayInput, type RecordedInput } from "@pe/host-internal/input-recording";
import { nativeInputIdentity } from "@pe/host-internal/input-recording";
import { HomeFiles, isProductHome } from "@pe/host-internal/home-files";
import {
  CaptureStore,
  RETAINED_FRAME,
  RetainedReadings,
  createRetainedBasis,
  retainedReadingOf,
  retainedNative,
  retainedReadings,
  retainedRequest,
} from "@pe/host-internal/sqlite";
import { bindWork, type RetainedReadingEnvelope } from "@pe/host-contracts/agent";
import { productFiles } from "./product-executors.generated.ts";
import { readLocal } from "./local-inputs.ts";
import { PictureCaptureStore } from "./captures-route.ts";
import { createHash } from "node:crypto";
import { nativeOutputLayer } from "./native-output.ts";
import { hostOpSafety } from "@pe/host-contracts/generated";
import {
  executionTargetSchema,
  NATIVE_BODY_VERSION_HEADER,
  sameAddress,
  type DocumentKey,
} from "@pe/host-contracts/agent";
import { z } from "zod";
import { HostInputContext } from "./input-context.ts";
import {
  CurrentInputConsumption,
  type InputConsumption,
  type ReadSetId,
} from "@pe/host-internal/input-occurrence";
import { HostInputReadSets } from "./input-occurrence.ts";
import { type ConsumerRecipe } from "@pe/host-internal/input-recording";
import type {
  RecordingReader,
  RecordingWriter,
  TakingObserver,
} from "@pe/host-internal/input-recording";
import { inputPort, type ReadSources } from "./reads/inputs.ts";
import { fingerprint, RefreshNeeded } from "@pe/host-internal/reads/evaluator";
import { Publications, type Publication } from "./reads/publications.ts";
import type { QueueHolder } from "@pe/host-contracts/agent/value";
import { History, localHistory } from "./reads/history.ts";
import { historyRoutes } from "./reads/history-routes.ts";
import { historyPoseSchema, addressSchema } from "@pe/host-contracts/agent";
import type { HostFactEntry, SettingTier } from "@pe/host-contracts/agent";
import { publishDepFacts } from "./feed.ts";
import { ActionJournalService, HostFactsService } from "./receipt-services.ts";
import { hostTimeline } from "./reads/work-timeline.ts";
import { peaSessionPort } from "./reads/shell-timeline.ts";
import { readInvalidations } from "./reads/invalidations.ts";
import { settingsFile } from "@pe/host-internal/read-graph";
import { onSettingWritten, watchSettingTiers } from "./tiered-settings.ts";
import { readSettingTiers } from "@pe/host-internal/settings-files";
import { graphRoute, graphRouteIds, registeredReads } from "./reads/routes.ts";
import { ResourceConnectionOwner } from "./request-services.ts";
import {
  capturedWorkReads,
  recordedWorkSource,
  workReadContext,
  type WorkInputRunner,
} from "./work-inputs.ts";

import { readingKey } from "@pe/host-contracts/agent";
import { canonicalJson, HostNativeRead, type NativeReadInput } from "@pe/host-internal/native-read";
import type { RequestIdentity as RequestIdentityKey } from "@pe/host-internal/request-contracts";
import { createRouteRegistrations } from "@pe/mcps";
import {
  Demand,
  RouteWorkspace,
  WorkCarriage,
  type ClockStamp,
  type DemandValue,
  type WorkReadContext,
} from "@pe/runtime";
import { observeResources, resourceSnapshot, type ResourceObserver } from "./resource-adapters.ts";
import { Context, Effect, Layer, Option, Result, Schema } from "effect";
import { HttpRouter, HttpServerResponse } from "effect/http";
import { RevitBridge, rosterRow } from "@pe/host-internal/bridge";
import { replayOperationCall, nativeReadResolveRoute, retainedNativeRead } from "./call-route.ts";
import { HostDocumentMarks } from "./document-marks.ts";
import { runPods } from "./family-actions.ts";
import { httpProblems, isDoorFailure } from "./http-problems.ts";
import { InvalidRead } from "@pe/host-internal/read-errors";
import { hostNativeReadFor } from "./recorded-native-read.ts";
import { recordedPeRoutes, type HostWork, type PeInvocationFactory } from "./pe-routes.ts";
import { hostOffer, hostState, hostWorkStore } from "./host-ownership.ts";
import { RequestIdentity } from "@pe/host-internal/request-identity";
import { markReadings } from "./resource-adapters.ts";
import { HostSessionInventory } from "./session-inventory.ts";
import { hostMachineClock } from "./machine.ts";
import { staticSpaLayer } from "./static-spa.ts";

import { guardedNativeRead, liveNativeRecipe } from "./native-read-root.ts";
const recordingCoverage = Effect.fail(
  new InvalidRead({
    message: "Recording does not cover this owner",
    status: 409,
    problem: "recording.coverage",
  }),
);
export const historicalRoutes = (inputs: HostInputContext["Service"], webRoot: string | null) =>
  Layer.mergeAll(readCoreRoutes(inputs), staticSpaLayer(webRoot, recordingCoverage)).pipe(
    Layer.provide(httpProblems),
  );

/** One host input HTTP/Work graph; live uses the bridge-subscribed retained owner, replay builds no live port. */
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
    readonly store?: import("@pe/runtime").RouteDocumentStore;
    readonly observed?: TakingObserver;
    readonly observedReadSet?: (
      recipe: ConsumerRecipe,
      id: ReadSetId,
      requestId: string | undefined,
      caller: import("@pe/host-contracts/agent").Caller | undefined,
    ) => void;
    readonly initialize?: (workspace: RouteWorkspace) => Promise<void>;
    readonly registrations?: HostWork["registrations"];
    readonly pointers?: HostWork["pointers"];
    /** The Machine's InputClock; the host's own owner unless a test drives one. */
    readonly machine?: (stamped: (clock: ClockStamp) => void) => () => void;
  } = {},
) {
  const runtime = yield* Effect.context<never>();
  const bridge = Option.getOrUndefined(Context.getOption(runtime, RevitBridge));
  const lane = inputs.lane;
  if (lane.kind === "fixture") return yield* Effect.die(Error("A fixture has no host input graph"));
  const basis = createRetainedBasis(lane, options.observed);
  const recorded = lane.kind === "recording";
  const live = recorded ? undefined : options.live;
  if (!recorded && (!live || !options.store))
    return yield* Effect.die(Error("Live input graph needs its real live inputs and Work store"));
  const writer = lane.kind === "live" ? lane.captureStore : undefined;
  const historyReader =
    lane.kind === "live" ? (lane.captureStore ?? lane.historyReader) : lane.recordingStore;
  const store = yield* Effect.serviceOption(CaptureStore);
  const captureStore = () =>
    Option.getOrThrowWith(store, () => Error("Observation store is unavailable"));
  const pictureService = yield* Effect.serviceOption(PictureCaptureStore);
  const pictures = recorded
    ? undefined
    : Option.isSome(pictureService)
      ? pictureService.value
      : yield* PictureCaptureStore.pipe(Effect.provide(PictureCaptureStore.layer()));
  // Spike (W1-reads-demand): one declaration per service picks its lane. Replay reads the
  // recording's takings with the lane's own `at` bindings; capture wraps the live service.
  const onLane = <S>(
    service: {
      recorded(reader: RecordingReader, bindings?: ReadonlyMap<string, string>): Layer.Layer<S>;
      capturing(writer: RecordingWriter, observed?: TakingObserver): Layer.Layer<S, never, S>;
    },
    live: Layer.Layer<S> | undefined,
  ): Layer.Layer<S> => {
    if (lane.kind === "recording") return service.recorded(lane.recordingStore, lane.bindings);
    if (!live) throw Error("A live lane needs its live service");
    return writer ? service.capturing(writer, options.observed).pipe(Layer.provide(live)) : live;
  };
  const services = yield* Layer.build(
    Layer.mergeAll(
      HostInputReadSets.layer(lane),
      guardedNativeRead().pipe(
        Layer.provide(
          hostNativeReadFor(
            lane,
            recorded
              ? liveNativeRecipe
              : nativeOutputLayer(pictures!).pipe(Layer.provide(live!.native)),
            basis?.observed,
          ),
        ),
        Layer.provide(Layer.succeed(HostInputContext, inputs)),
      ),
      recorded
        ? HomeFiles.recorded(lane.recordingStore)
        : writer
          ? HomeFiles.capturing(writer, options.observed).pipe(Layer.provide(live!.files))
          : live!.files,
      recorded
        ? HostDocumentMarks.recorded(lane.recordingStore)
        : writer
          ? HostDocumentMarks.capturing(writer, options.observed).pipe(Layer.provide(live!.marks))
          : live!.marks,
      onLane(HostSessionInventory, live?.inventory),
    ),
  );
  const provided = Context.merge(runtime, services);
  const run = <A, E>(effect: Effect.Effect<A, E>) => runPods({}, Effect.provide(effect, provided));
  const registrations = options.registrations ?? createRouteRegistrations();
  const workspace = new RouteWorkspace({
    publicationActor: () => workActorOf(currentCaller()),
    registrations,
    ...(recorded
      ? { recorded: recordedWorkSource(lane.recordingStore) }
      : {
          store: options.store!,
          ...(writer ? { capture: capturedWorkReads(writer, run, options.observed) } : {}),
        }),
    authorizeMutation: (verb) => {
      const refusal = inputs.check({ kind: "work", verb });
      if (refusal) throw refusal;
    },
  });
  yield* Effect.promise(() => workspace.ready);
  if (!recorded && options.initialize) yield* Effect.promise(() => options.initialize!(workspace));
  const owner = recorded ? new RetainedReadings() : live!.owner;
  const files = Context.get(services, HomeFiles),
    marks = Context.get(services, HostDocumentMarks);
  const readSets = Context.get(services, HostInputReadSets);
  const publications = new Publications();
  const history = writer
    ? new History(writer, run, writer, publications)
    : historyReader
      ? new History(historyReader, run)
      : undefined;
  if (history) {
    // Optional: the recording lane's inputs are built before host-program opens the journal.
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
  // The Timeline reads receipts from the action journal; a lane built before the journal opens has no Timeline.
  const timelineJournal = Option.getOrUndefined(yield* Effect.serviceOption(ActionJournalService));
  const shellLog = recorded
    ? undefined
    : Option.getOrUndefined(yield* Effect.serviceOption(HostFactsService));
  const peaSessions = peaSessionPort();
  let settingWatches: ReturnType<typeof watchSettingTiers> | undefined;
  // External tier edits reach the read graph and `/feed` alike; the watches start with the graph's.
  const tierEdits = new Set<(tier: SettingTier, owner: string) => void>();
  const invalidations = readInvalidations(
    workspace,
    marks,
    recorded,
    publications,
    // Firm changes, external tier edits and local writes all move the settings input.
    (changed) => {
      const stopFiles = files.subscribe?.((name) => {
        changed(name);
        if (name === "firm") changed("settings");
      });
      settingWatches = watchSettingTiers((tier, owner) => {
        changed("settings");
        for (const edited of tierEdits) edited(tier, owner);
      });
      const stopSettings = onSettingWritten(() => changed("settings"));
      return () => {
        stopFiles?.();
        stopSettings();
        settingWatches?.close();
      };
    },
    timelineJournal && ((changed) => timelineJournal.subscribe({ kinds: ["action"] }, changed)),
    options.machine ?? hostMachineClock,
    shellLog && ((changed: (entry: HostFactEntry) => void) => shellLog.subscribe(changed)),
    peaSessions.subscribe,
  );
  yield* Effect.addFinalizer(() => Effect.sync(invalidations.close));
  // The same causes as facts (Seam 2), for readers that hold deps instead of a publication.
  const depFacts =
    shellLog &&
    publishDepFacts(shellLog, {
      files: files.subscribe,
      settings: (changed) => {
        tierEdits.add(changed);
        const stopWrites = onSettingWritten(({ tier, owner }) => changed(tier, owner));
        return () => {
          tierEdits.delete(changed);
          stopWrites();
        };
      },
      peaSessions: peaSessions.subscribe,
      machine: options.machine ?? hostMachineClock,
    });
  if (depFacts) yield* Effect.addFinalizer(() => Effect.sync(depFacts.close));
  const json = (value: unknown) =>
    Schema.decodeUnknownSync(Schema.Json)(JSON.parse(JSON.stringify(value)));
  const assetInput = (sha: string) => ({ kind: "files" as const, file: `capture:${sha}` });
  const asset = (sha: string, owned = false) => {
    if (!/^[0-9a-f]{64}$/.test(sha)) throw Error("Invalid capture hash");
    const input = assetInput(sha);
    const read: Effect.Effect<string, import("@pe/host-internal/request-contracts").DoorFailure> =
      recorded
        ? replayInput(
            lane.recordingStore,
            input,
            "{}",
            Schema.String,
            owned
              ? undefined
              : lane.recordingStore.candidates(canonicalJson(input)).find((t) => t.scope === "{}")
                  ?.id,
          )
        : (() => {
            const value = Effect.tryPromise({
              try: async () => {
                const bytes = await pictures!.blob(sha);
                if (!bytes || createHash("sha256").update(bytes).digest("hex") !== sha)
                  throw Error(`Capture ${sha} has no valid retained PNG`);
                return bytes.toString("base64");
              },
              catch: (error) =>
                new InvalidRead({
                  message: String(error),
                  status: 404,
                  problem: "capture.missing",
                }),
            });
            return writer
              ? captureInput(writer, input, "{}", Schema.String, value, options.observed)
              : value;
          })();
    return read.pipe(
      Effect.map((encoded) => {
        const bytes = Buffer.from(encoded, "base64");
        if (createHash("sha256").update(bytes).digest("hex") !== sha)
          throw Error("Recorded capture bytes do not match their address");
        return bytes;
      }),
    );
  };
  const child = (parent: InputConsumption, recipe: ConsumerRecipe) => {
    const next = parent.child(recipe);
    if (Result.isFailure(next)) throw next.failure;
    return next.success;
  };
  const sealed = (current: InputConsumption) =>
    current.seal.pipe(
      Effect.tap(() =>
        Effect.gen(function* () {
          const request = yield* Effect.serviceOption(RequestIdentity);
          if (writer && !writer.capture.truncated())
            yield* Effect.try(() =>
              options.observedReadSet?.(
                current.recipe,
                current.id,
                Option.isSome(request) ? request.value.requestId : undefined,
                Option.isSome(request) ? request.value.caller : undefined,
              ),
            ).pipe(
              Effect.catch(() => {
                const at = writer.capture.begin();
                return at === null
                  ? Effect.void
                  : writer.capture.stop(at, "observer", {
                      site: "builtin",
                      op: current.recipe.key,
                    });
              }),
            );
        }),
      ),
    );
  const retained = (
    current: InputConsumption,
    input: NativeReadInput,
    readOptions: { version?: string; refresh?: string },
    role: "acquire" | "validate" | "join" | "beyond" | "none",
    document: HostSessionInventory["Service"]["document"],
    onRead?: Parameters<typeof retainedNativeRead>[3]["onRead"],
  ) =>
    Effect.gen(function* () {
      const nested = yield* Effect.try({
        try: () =>
          child(current, {
            key: RETAINED_FRAME,
            input: json({
              key: input.key,
              request: input.input,
              expectedVersion: readOptions.version ?? null,
              role,
            }),
            scope: canonicalJson(input.scope),
          }),
        catch: (error) =>
          isDoorFailure(error)
            ? error
            : new InvalidRead({
                message: String(error),
                status: 409,
                problem: "recording.context",
              }),
      });
      return yield* retainedNativeRead(owner, input, readOptions, { document, basis, onRead }).pipe(
        Effect.onExit(() => sealed(nested)),
        Effect.ensuring(nested.close),
        Effect.provideService(CurrentInputConsumption, nested),
      );
    });
  const invocation: PeInvocationFactory = async (request, web, fallback, matched) => {
    if (![...graphRouteIds, "work.get", "reading.get"].includes(matched.id)) return {};
    const identity = Context.get(request, RequestIdentity);
    const connectionOwner = Option.getOrNull(Context.getOption(request, ResourceConnectionOwner));
    const admitted = Context.add(provided, RequestIdentity, identity);
    const invoke = <A, E>(effect: Effect.Effect<A, E, RequestIdentityKey | HostNativeRead>) =>
      runPods({}, Effect.provide(effect, admitted));
    const timeline =
      timelineJournal && !recorded
        ? hostTimeline(workspace, timelineJournal, async () => {
            const result = await invoke(Context.get(services, HostSessionInventory).list());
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
    const stream = matched.id === "reading.get";
    const input = matched.input;
    const graphInput = graphRouteIds.includes(matched.id)
      ? valueReadRequest.parse(input.body)
      : null;
    const at = web.headers.get("x-pe-history-point");
    const saved = Boolean(at && web.headers.get("x-pe-history-compare") !== "now");
    if (graphInput?.release)
      return {
        readGraph: async () => {
          if (saved) localHistory(identity.caller);
          else
            publications.release(
              canonicalJson([identity.caller, graphInput.subscription]),
              graphInput.generation,
            );
          return {
            key: "",
            generation: graphInput.generation,
            version: 0,
            value: null,
            state: "superseded",
          };
        },
      };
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
            : (await invoke(Context.get(services, HostSessionInventory).list())).sessions.flatMap(
                (session) =>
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
    const graphRequest = graph?.publication;
    const rawArgs = graph?.args;
    const rawTarget =
      rawArgs && typeof rawArgs === "object" && "target" in rawArgs ? rawArgs.target : undefined;
    const target = executionTargetSchema.safeParse(rawTarget);
    // A read names its document by key, bare or as an execution target (ADR 0060).
    const document = documentKeySchema.safeParse(
      target.data?.kind === "document" ? target.data.key : rawTarget,
    ).data;
    // The session is the one roster row that holds the key; it is evidence for the queue view only.
    const session =
      (document && bridge && !recorded
        ? rosterRow(await invoke(bridge.list), document)?.sessionId
        : undefined) ??
      (target.data?.kind === "session" ? target.data.session : identity.scope.bridgeSessionId);
    if (saved && at && graph) {
      return {
        readGraph: async () => {
          localHistory(identity.caller);
          if (!graphRequest)
            throw new InvalidRead({
              message: "This read was never published at this point",
              status: 409,
              problem: "history.unavailable",
            });
          if (!history)
            throw new InvalidRead({
              message: "History storage is unavailable",
              status: 409,
              problem: "history.unavailable",
            });
          const pose = historyPoseSchema.parse(
            JSON.parse(decodeURIComponent(web.headers.get("x-pe-history-page") ?? "")),
          );
          const raw = await history.publication(at, pose.instance, graph.name, graph.key);
          return { ...(raw as object), generation: graphRequest.generation };
        },
      };
    }
    const admission = graphRequest
      ? publications.admission(
          canonicalJson([identity.caller, graphRequest.subscription]),
          graphRequest.generation,
          !recorded && bridge && session
            ? (notify) => bridge.observeHolder(session, notify)
            : undefined,
        )
      : undefined;
    if (admission) {
      if (web.signal.aborted) admission.close();
      else web.signal.addEventListener("abort", admission.close, { once: true });
    }
    try {
      const recipe: ConsumerRecipe = {
        key: matched.id,
        input: json(graph ? { body: { read: graph.name, args: graph.args } } : input),
        scope: canonicalJson(json(identity.scope)),
      };
      // Transport registration consumes no recording; POST-added keys admit their own frames.
      const consumption =
        recorded && stream
          ? undefined
          : await invoke(readSets.open(recipe, (graph?.readSet as ReadSetId) ?? null));
      const scoped =
        (current: InputConsumption): WorkInputRunner =>
        (effect) =>
          runPods(
            {},
            Effect.provide(effect, Context.add(admitted, CurrentInputConsumption, current)),
          );
      const complete = (current: InputConsumption) => scoped(current)(sealed(current));
      const activeFrames = new Map<InputConsumption, symbol>();
      let closingResources = false;
      const closeResources = () => {
        if (consumption && closingResources && !activeFrames.size) void invoke(consumption.close);
      };
      const finishFrame = async (current: InputConsumption) => {
        try {
          await invoke(current.close);
        } finally {
          activeFrames.delete(current);
          closeResources();
        }
      };
      const inventory = Context.get(services, HostSessionInventory);
      // Every host-only input starts a taking in the same evaluation as native and Work inputs.
      const takeOwner = (
        current: InputConsumption,
        input: RecordedInput,
        live: () => Promise<unknown>,
      ) => {
        const scope = "{}";
        const codec = Schema.Json;
        const effect = recorded
          ? replayInput(lane.recordingStore, input, scope, codec)
          : (() => {
              const value = Effect.tryPromise({
                try: async () => json(await live()),
                catch: (error) =>
                  new InvalidRead({ message: String(error), status: 409, problem: "input.failed" }),
              });
              return writer
                ? captureInput(writer, input, scope, codec, value, options.observed)
                : value;
            })();
        return scoped(current)(effect);
      };
      // A product's own host file: its body, with the stores and the inventory this host holds.
      const productFile = async ({ run, emits }: (typeof productFiles)[string], args: unknown) => {
        const host = {
          deps: hostOffer(captureStore(), files),
          document: (target: DocumentKey) => invoke(inventory.document(target)),
          sessions: () => invoke(inventory.list()),
        };
        if (!emits) return run(args, host);
        // The kernel keeps what an emitting file returns, as it does for a `snapshot` call: a
        // document that moved or changed since the body began withdraws the answer.
        const { target } = z.object({ target: documentKeySchema }).parse(args);
        const address = async () => (await host.document(target)).address;
        const before = await address();
        const kept = await invoke(
          host.deps.captures.kept.of(emits.kind, emits.schema).refresh(
            target,
            Effect.tryPromise({
              try: async () => {
                const capture = await run(args, host);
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
      const takeFile = (name: string, args: unknown, current: InputConsumption) =>
        takeOwner(current, { kind: "files", file: canonicalJson([name, json(args)]) }, () =>
          Object.hasOwn(productFiles, name)
            ? productFile(productFiles[name]!, args)
            : name === "settings"
              ? (async () => {
                  // The project tier is the home the target model's pointer names (homes freeze shape 4).
                  const { owner, target } = settingsFile.input.parse(args);
                  const pointer = target
                    ? (await invoke(inventory.document(target))).projectHome
                    : null;
                  return settingWatches
                    ? settingWatches.read(owner, pointer)
                    : readSettingTiers(owner, pointer);
                })()
              : name.startsWith("local:")
                ? readLocal(name.slice(6), args)
                : Promise.reject(Error(`Unknown file input ${name}`)),
        );
      const sources = (current: InputConsumption): ReadSources => {
        const context = Context.add(admitted, CurrentInputConsumption, current);
        const invoke = <A, E>(effect: Effect.Effect<A, E, RequestIdentityKey | HostNativeRead>) =>
          runPods({}, Effect.provide(effect, context));
        const documents = new Map<string, ReturnType<typeof inventory.document>>();
        // One roster read per key for the whole evaluation.
        const documentRead: typeof inventory.document = (ref) =>
          Effect.gen(function* () {
            let read = documents.get(ref);
            if (!read) {
              read = yield* Effect.cached(inventory.document(ref));
              documents.set(ref, read);
            }
            return yield* read;
          });
        const document = (ref: DocumentKey) => invoke(documentRead(ref));
        return {
          file: (name, args) =>
            name === "firm"
              ? invoke(files.firm(String(args)))
              : isProductHome(name)
                ? (async () => {
                    const ref = args ? documentKeySchema.parse(args) : null;
                    const pointer = ref ? (await document(ref)).projectHome : null;
                    return invoke(files.home(name, pointer));
                  })()
                : name === "capture"
                  ? scoped(current)(asset(String(args), true)).then(() => String(args))
                  : takeFile(name, args, current),
          workKey: async (ref, route) => {
            // The row read refuses a closed or ambiguous document before its Work is named.
            return bindWork(route, (await document(ref)).key);
          },
          inputs: {
            consumption: current,
            run: scoped(current),
            work: workReadContext(current, scoped(current)),
          },
          resource: (request) =>
            // The session inventory is no resource adapter's (`fallback` refuses it). A graph read takes
            // it from the owner the stream door uses (`retainedResource`), as that owner's own taking:
            // inside `takeOwner` it would be one taking nested in another on the same consumption.
            (request as { kind: string }).kind === "inventory"
              ? invoke(inventory.list())
              : takeOwner(
                  current,
                  { kind: "resource", key: "snapshot", args: canonicalJson(json(request)) },
                  () => {
                    resourceReadingSchema.parse(request);
                    return new Promise((resolve, reject) => {
                      let settled = false,
                        stop = () => {};
                      stop = fallback(
                        request as Parameters<ResourceObserver>[0],
                        (frame) => {
                          if (frame.kind === "snapshot") {
                            settled = true;
                            resolve(frame.value);
                            stop();
                          } else if (frame.kind === "failure") {
                            settled = true;
                            reject(Error(frame.error));
                            stop();
                          }
                        },
                        0,
                      );
                      if (settled) stop();
                    });
                  },
                ),
          call: async (key, input, target, version, role, signal, demand, label) => {
            // Interrupt only this native read join. NativeReads retains restoration and terminal custody.
            const take = async <A, E>(
              effect: Effect.Effect<A, E, RequestIdentityKey | HostNativeRead>,
            ) => {
              const result = await runPods(
                {},
                Effect.provide(effect, context).pipe(Effect.result),
                { signal },
              );
              if (result._tag === "Failure") throw result.failure;
              return result.success;
            };
            const chosen = executionTargetSchema.parse(target);
            const safety = hostOpSafety[key as keyof typeof hostOpSafety];
            if (!safety || (safety.effect !== "Read" && safety.effect !== "TransactRead"))
              throw Error(`Native leaf is not a catalog Read: ${key}`);
            const ref = chosen.kind === "document" ? chosen.key : null;
            const retainedBy = retainedReadingOf(key);
            if (!retainedBy) {
              const native = Context.get(services, HostNativeRead);
              // A `host` target names no Revit, so the session resolver refuses it.
              const scope = ref
                ? { documentKey: ref }
                : chosen.kind === "session"
                  ? { bridgeSessionId: chosen.session }
                  : chosen.kind === "sdk-session"
                    ? { session: chosen.selection }
                    : {};
              const answer = await take(
                native.read({ key, input, scope, waitForRetirement: true, demand, label }),
              );
              return new Response(JSON.stringify(answer.value), {
                // Admission generations fence native flights; sealed read versions describe content.
                // Keep freshness evidence in the native taking, outside the Value's content identity.
                headers: { [NATIVE_BODY_VERSION_HEADER]: fingerprint(answer.value) },
              });
            }
            if (!ref) throw Error("Retained document read requires a document target");
            // A session-scoped retained reading is kept per session: the one whose roster holds the key.
            const scope =
              retainedBy.scope === "session"
                ? { bridgeSessionId: (await invoke(documentRead(ref))).session }
                : { documentKey: ref };
            return HttpServerResponse.toWeb(
              await take(retained(current, { key, input, scope }, { version }, role, documentRead)),
            );
          },
        };
      };
      const observeFrame = (
        reading: Parameters<ResourceObserver>[0],
        publish: Parameters<ResourceObserver>[1],
        after: Parameters<ResourceObserver>[2],
        subscription?: Request,
        recordedFrame?: InputConsumption,
      ) => {
        if (
          !recorded &&
          !["work", "work-acks", "inventory"].includes(reading.kind) &&
          !retainedRequest(reading)
        )
          return fallback(reading, publish, after, subscription);
        class FrameCarriage extends WorkCarriage {
          constructor(
            readonly subscription?: ReadSetId,
            readonly envelope?: RetainedReadingEnvelope,
          ) {
            super();
          }
        }
        const frameRuns = new WeakMap<WorkCarriage, WorkInputRunner>();
        const readyFrames = new Set<InputConsumption>();
        const frameOwner = Symbol();
        let released = false;
        const frameRecipe: ConsumerRecipe = {
          key: "resource.frame",
          input: json(reading),
          scope: recipe.scope,
        };
        const frame = (recipe = frameRecipe) => {
          const current = recordedFrame ?? child(consumption!, recipe);
          activeFrames.set(current, frameOwner);
          return current;
        };
        const work: WorkReadContext = {
          begin: (read) => {
            try {
              const current = frame();
              const run: WorkInputRunner = (effect) =>
                scoped(current)(effect).finally(() => {
                  if (released) return finishFrame(current);
                  readyFrames.add(current);
                });
              const begun = workReadContext(current, run).begin(read);
              if (begun.ok && begun.carriage) frameRuns.set(begun.carriage, scoped(current));
              else void finishFrame(current);
              return begun;
            } catch (error) {
              return { ok: false, error };
            }
          },
        };
        const retainedResource: ResourceObserver = (reading, publish) => {
          let closed = false,
            release = () => {};
          const key = readingKey(reading);
          if (reading.kind === "inventory") {
            let subscription: ReadSetId | undefined;
            const read = async () => {
              const current = subscription
                ? await invoke(readSets.open(frameRecipe, null))
                : frame();
              activeFrames.set(current, frameOwner);
              try {
                if (subscription)
                  await scoped(current)(current.linkReadSet("subscription", subscription));
                const result = await scoped(current)(
                  Effect.provideService(Effect.result(inventory.list()), RequestIdentity, identity),
                );
                if (!released) {
                  await complete(current);
                  subscription ??= current.id;
                }
                return result;
              } finally {
                await finishFrame(current);
              }
            };
            const fail = (error: unknown) => {
              const message = error instanceof Error ? error.message : String(error);
              if (!released)
                publish({
                  kind: "failure",
                  key,
                  error: message,
                  failure: {
                    kind: "failed",
                    code: isDoorFailure(error) ? error.problem : "ReadingFailed",
                    message,
                  },
                });
            };
            const accept = (result: DemandValue<Awaited<ReturnType<typeof read>>>) => {
              if (released) return;
              if ("error" in result) {
                fail(Error(result.error));
                return;
              }
              if (Result.isFailure(result.value)) fail(result.value.failure);
              else publish(resourceSnapshot(key, { value: result.value.success }));
            };
            if (recorded) {
              void read()
                .then((value) => accept({ value }))
                .catch(fail);
              return () => {};
            }
            // ADR0029 shared native dispatch does not share metadata consumers: each keeps its own context.
            return new Demand().observe(key, read, inventory.subscribe, accept);
          }
          const registered = retainedRequest(reading);
          if (!registered) {
            publish({
              kind: "failure",
              key,
              error: "Recording does not cover this reading owner",
              failure: {
                kind: "failed",
                code: "recording.coverage",
                message: "Recording does not cover this reading owner",
              },
            });
            return () => {};
          }
          const input = retainedNative(registered);
          const current = frame();
          void invoke(retained(current, input, {}, "acquire", inventory.document))
            .then(async (response) => {
              await HttpServerResponse.toWeb(response).body?.cancel();
              if (closed) {
                await finishFrame(current);
                return;
              }
              readyFrames.add(current);
              let first = true;
              if (!closed)
                release = owner.observe(registered, (value) => {
                  try {
                    // A notification observes an envelope, not another taking of the acquired native body.
                    const carriage = new FrameCarriage(first ? undefined : current.id, value);
                    first = false;
                    frameRuns.set(carriage, scoped(current));
                    publish(resourceSnapshot(key, { value }), carriage);
                  } catch (error) {
                    const failure = error as InvalidRead;
                    publish({
                      kind: "failure",
                      key,
                      error: failure.message,
                      failure: {
                        kind: "failed",
                        code: failure.problem ?? "ReadingFailed",
                        message: failure.message,
                      },
                    });
                  }
                });
            })
            .catch(async (error) => {
              await finishFrame(current);
              if (!closed)
                publish({
                  kind: "failure",
                  key,
                  error: error.message,
                  failure: {
                    kind: "failed",
                    code: error.problem ?? "ReadingFailed",
                    message: error.message,
                  },
                });
            });
          return () => {
            closed = true;
            release();
          };
        };
        const release = markReadings(marks, async (ref, key, at, carriage, update) => {
          const runFrame = carriage ? frameRuns.get(carriage) : undefined;
          if (!runFrame) {
            if (!ref) return null;
            if (!recorded && (!writer || writer.capture.truncated()))
              return invoke(marks.readFrame(ref, key, at));
            throw new InvalidRead({
              message: "Resource frame lost its consumption context",
              status: 409,
              problem: "recording.context",
            });
          }
          return runFrame(
            Effect.gen(function* () {
              const active = yield* Effect.serviceOption(CurrentInputConsumption);
              if (Option.isNone(active))
                return yield* new InvalidRead({
                  message: "Frame runner has no consumption",
                  status: 409,
                  problem: "recording.context",
                });
              const previous = active.value;
              const independent =
                !recorded &&
                (update || (carriage instanceof FrameCarriage && !!carriage.subscription));
              const current = independent
                ? yield* readSets.open(
                    carriage instanceof FrameCarriage && carriage.envelope
                      ? {
                          ...frameRecipe,
                          key: "resource.notification",
                          input: json({ reading, envelope: carriage.envelope }),
                        }
                      : previous.recipe,
                    null,
                  )
                : previous;
              if (independent) activeFrames.set(current, frameOwner);
              readyFrames.delete(current);
              if (!update && carriage) frameRuns.set(carriage, scoped(current));
              return yield* Effect.tryPromise({
                try: async () => {
                  try {
                    if (released)
                      throw new InvalidRead({
                        message: "Resource subscription is closed",
                        status: 409,
                        problem: "recording.context",
                      });
                    if (update) await scoped(current)(current.linkReadSet("value", previous.id));
                    else if (carriage instanceof FrameCarriage && carriage.subscription)
                      await scoped(current)(
                        current.linkReadSet("subscription", carriage.subscription),
                      );
                    if (ref && writer && !writer.capture.truncated())
                      await scoped(current)(
                        inventory.document(ref).pipe(
                          Effect.provideService(RequestIdentity, identity),
                          Effect.catch(() => {
                            const at = writer.capture.begin();
                            return at === null
                              ? Effect.void
                              : writer.capture.stop(at, "unsupported", {
                                  site: "builtin",
                                  op: "inventory.document",
                                });
                          }),
                        ),
                      );
                    const value = ref ? await scoped(current)(marks.readFrame(ref, key, at)) : null;
                    if (!released) await complete(current);
                    return value;
                  } finally {
                    await finishFrame(current);
                  }
                },
                catch: (error) =>
                  isDoorFailure(error)
                    ? error
                    : new InvalidRead({
                        message: String(error),
                        status: 409,
                        problem: "recording.context",
                      }),
              });
            }),
          );
        })(observeResources(workspace, retainedResource, work))(reading, publish, after);
        return () => {
          released = true;
          release();
          for (const current of readyFrames) void finishFrame(current);
          readyFrames.clear();
          if (writer?.capture.truncated())
            for (const [current, owner] of activeFrames)
              if (owner === frameOwner) void finishFrame(current);
        };
      };
      const observe: ResourceObserver = (reading, publish, after, subscription) => {
        // A read publication's invalidation rides the tab's one stream (HTTP/1.1 gives an origin 6
        // sockets; a stream per read starved the rest). Metadata only, per caller: the value travels
        // once in the read response. It is answered before the lanes part, so it opens no read set
        // and consumes no recording, as the retired /pe/read-events did not.
        if (reading.kind === "publication") {
          const key = readingKey(reading);
          const { generation } = reading;
          const subscription = canonicalJson([identity.caller, reading.subscription]);
          let state: Pick<Publication<unknown>, "version" | "refreshCause"> & {
            state: string;
            retry?: number;
          } = { version: 0, state: "absent" };
          let holder: QueueHolder = null,
            statusVersion = 0;
          const send = () =>
            publish({
              kind: "snapshot",
              key,
              value: { generation, ...state, ...(statusVersion && { holder, statusVersion }) },
            });
          const stop = publications.observe(
            subscription,
            ({ generation: current, version, state: lifecycle, refreshCause }, retry) => {
              if (current !== generation) return;
              state = { version, state: lifecycle, refreshCause, retry };
              send();
            },
          );
          const stopHolder = publications.observeHolder(
            subscription,
            (current, nextHolder, version) => {
              if (current !== generation) return;
              holder = nextHolder;
              statusVersion = version;
              send();
            },
          );
          // Every key is answered once, so a stream that carries only this key is never silent.
          if (state.state === "absent" && !statusVersion) send();
          return () => {
            stopHolder();
            stop();
          };
        }
        if (!recorded) return observeFrame(reading, publish, after, subscription);
        let released = false,
          release = () => {};
        void invoke(
          readSets.open({ key: "resource.frame", input: json(reading), scope: recipe.scope }, null),
        )
          .then(async (current) => {
            if (released) {
              await invoke(current.close);
              return;
            }
            try {
              const stop = observeFrame(
                reading,
                (frame, carriage) => {
                  if (frame.kind !== "failure") {
                    publish(frame, carriage);
                    return;
                  }
                  void finishFrame(current).then(() => {
                    if (!released) publish(frame, carriage);
                  });
                },
                after,
                subscription,
                current,
              );
              release = () => {
                stop();
                void finishFrame(current);
              };
            } catch (error) {
              await finishFrame(current);
              throw error;
            }
          })
          .catch((error: unknown) => {
            const message = error instanceof Error ? error.message : String(error);
            if (!released)
              publish({
                kind: "failure",
                key: readingKey(reading),
                error: message,
                failure: {
                  kind: "failed",
                  code: isDoorFailure(error) ? error.problem : "ReadingFailed",
                  message,
                },
              });
          });
        return () => {
          released = true;
          release();
        };
      };
      const source = consumption ? sources(consumption) : undefined;
      let deferredClose = false;
      return {
        ...(graph && source && consumption
          ? {
              readGraph: async () => {
                const evaluatorPort = inputPort({
                  leaves: registeredReads.leaves,
                  timeline,
                  shellLog,
                  peaSessions,
                  source,
                  workspace,
                  marks,
                  run: scoped(consumption),
                  evaluation: consumption.id,
                  origin: () => inputs.source,
                  revision: invalidations.revision,
                });
                const reuseAddress = document && bridge?.documentAddress(document);
                let settledMarks: Promise<void> | undefined;
                const port =
                  !recorded &&
                  !graph.readSet &&
                  bridge &&
                  document &&
                  reuseAddress !== undefined &&
                  (!writer || (reuseAddress && !writer.capture.truncated()))
                    ? Object.assign(evaluatorPort, {
                        reuse: {
                          target: document,
                          scope: canonicalJson([identity.caller, recipe.scope, reuseAddress]),
                          ready: async (nativeKeys: readonly string[]) => {
                            for (const key of nativeKeys)
                              if (
                                (await invoke(Effect.result(admitNativeCaller(key))))._tag !==
                                "Success"
                              )
                                return false;
                            settledMarks = marks.settled?.();
                            await settledMarks;
                            return true;
                          },
                          current: () =>
                            !writer?.capture.truncated() &&
                            (!settledMarks || settledMarks === marks.settled?.()) &&
                            bridge.documentAddress(document) === reuseAddress,
                        },
                      })
                    : evaluatorPort;
                return graph.publication
                  ? graph.publish(
                      publications,
                      canonicalJson([identity.caller, graph.publication.subscription]),
                      graph.publication.generation,
                      port,
                      history && writer && document
                        ? async (publication) => {
                            // Live inventory and header validation stay awaited (fail closed);
                            // sealing and History.record run off the live read path after publication commits (K4).
                            const row = await scoped(consumption)(
                              inventory
                                .document(document)
                                .pipe(Effect.provideService(RequestIdentity, identity)),
                            );
                            const key = row.key;
                            if (
                              publication.value?.inputs !== consumption.id &&
                              row.address !== reuseAddress
                            )
                              throw new RefreshNeeded(
                                "The document address changed",
                                "document-mark",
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
                            const subscriptionKey = canonicalJson([
                              identity.caller,
                              graph.publication!.subscription,
                            ]);
                            return () => {
                              deferredClose = true;
                              history.enqueueRecord(
                                subscriptionKey,
                                graph.name,
                                pose,
                                key,
                                publication,
                                async () => {
                                  try {
                                    if (publication.value?.inputs === consumption.id)
                                      await complete(consumption);
                                  } finally {
                                    await invoke(consumption.close);
                                  }
                                },
                              );
                            };
                          }
                        : undefined,
                      admission,
                    )
                  : graph.evaluate(port).catch((error: unknown) => {
                      if (isDoorFailure(error)) throw error;
                      throw new InvalidRead({
                        message: error instanceof Error ? error.message : String(error),
                        status: 409,
                        problem: "read.refresh-needed",
                      });
                    });
              },
            }
          : {}),
        ...(source && {
          work: source.inputs!.work,
          document: (ref: DocumentKey) =>
            runPods(
              {},
              Effect.provide(
                inventory.document(ref),
                Context.add(admitted, CurrentInputConsumption, consumption!),
              ),
            ),
        }),
        observe,
        closeResources: () => {
          closingResources = true;
          closeResources();
        },
        resourceOwner: connectionOwner,
        finish: async (result) => {
          if (stream) {
            if (consumption && ("error" in result || !result.response.ok))
              await invoke(consumption.close);
            return;
          }
          try {
            if ("response" in result && result.response.ok) {
              if (!graph?.publication || !history || !writer || !document)
                await complete(consumption!);
            }
          } catch {
            const at = writer?.capture.begin();
            if (at != null)
              await invoke(
                writer!.capture.stop(at, "io", {
                  site: "builtin",
                  op: consumption?.recipe.key ?? "read.finish",
                }),
              );
          } finally {
            if (admission) web.signal.removeEventListener("abort", admission.close);
            admission?.close();
            if (consumption && !deferredClose) await invoke(consumption.close);
          }
        },
      };
    } catch (error) {
      if (admission) web.signal.removeEventListener("abort", admission.close);
      admission?.close();
      throw error;
    }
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
      const inventory = Context.get(services, HostSessionInventory);
      const root = yield* readSets.open(
        {
          key: "native.call",
          input: json({
            ...raw,
            version: readOptions.version ?? null,
            refresh: readOptions.refresh ?? null,
          }),
          scope: canonicalJson(raw.scope),
        },
        null,
      );
      return yield* Effect.gen(function* () {
        const selected = raw.scope.bridgeSessionId
          ? {
              ...raw.scope,
              bridgeSessionId: (yield* inventory.attachment(raw.scope.bridgeSessionId)).sessionId,
            }
          : raw.scope;
        const session = yield* inventory.session(selected);
        const documentKey = documentKeySchema.safeParse(selected.documentKey).data;
        const response = yield* retained(
          root,
          { ...raw, scope: { ...selected, bridgeSessionId: session.sessionId } },
          readOptions,
          "acquire",
          inventory.document,
          onRead,
        );
        if (
          writer &&
          !writer.capture.truncated() &&
          documentKey &&
          retainedReadingOf(raw.key)?.scope !== "session"
        )
          yield* inventory.document(documentKey).pipe(
            Effect.catch(() => {
              const at = writer.capture.begin();
              return at === null
                ? Effect.void
                : writer.capture.stop(at, "unsupported", {
                    site: "builtin",
                    op: "inventory.document",
                  });
            }),
          );
        return response;
      }).pipe(
        Effect.tap(() => sealed(root)),
        Effect.ensuring(root.close),
        Effect.provideService(CurrentInputConsumption, root),
        Effect.provideService(HostNativeRead, Context.get(services, HostNativeRead)),
      );
    });
  const commandRead = async <A>(
    admission: import("@pe/host-contracts/agent").ActionAdmission,
    method: "read" | "view",
    key: import("@pe/host-contracts/agent").WorkKey,
    route: string,
    read: (context: import("@pe/runtime").WorkReadContext) => Promise<A>,
  ) => {
    const current = await run(
      readSets.open(
        {
          key: `command.work.${method}`,
          input: json({ id: admission.id, command: admission.key, key, route }),
          scope: canonicalJson(json(admission.target)),
        },
        null,
      ),
    );
    const scoped: WorkInputRunner = (effect) =>
      run(Effect.provideService(effect, CurrentInputConsumption, current));
    try {
      const value = await read(workReadContext(current, scoped));
      if (writer && !writer.capture.truncated()) await scoped(sealed(current));
      return value;
    } finally {
      await run(current.close);
    }
  };
  const commandReads: NonNullable<import("./command-executor.ts").CommandResources["workReads"]> = (
    admission,
  ) => ({
    read: (key, route) =>
      commandRead(admission, "read", key, route, (context) => workspace.read(key, route, context)),
    view: (key, route) =>
      commandRead(admission, "view", key, route, (context) => workspace.view(key, route, context)),
  });
  const work = {
    workspace,
    registrations,
    pointers: options.pointers,
    peaSessions,
    reads: commandReads,
  };
  const nativeCall = Effect.fn("Reads.nativeBody")(function* (raw: NativeReadInput) {
    const { answer } = yield* nativeBody(raw, Context.get(services, HostNativeRead).read(raw));
    return HttpServerResponse.jsonUnsafe(answer.value, {
      headers: { "x-pe-native-request-id": answer.nativeRequestId },
    });
  });
  const nativeBody = Effect.fn("Reads.nativeBodyCapture")(function* (
    raw: NativeReadInput,
    read: Effect.Effect<
      import("@pe/host-internal/request-contracts").NativeAnswer<Schema.Json>,
      import("@pe/host-internal/request-contracts").DoorFailure,
      RequestIdentityKey | HostNativeRead
    >,
  ) {
    yield* admitNativeCaller(raw.key);
    const takingId =
      lane.kind === "recording" ? lane.bindings?.get(yield* nativeInputIdentity(raw)) : undefined;
    const root = yield* readSets.open(
      { key: "native.call", input: json(raw), scope: canonicalJson(raw.scope) },
      takingId === undefined ? null : { takingId },
    );
    return yield* Effect.gen(function* () {
      const answer = yield* read;
      if (writer && "key" in answer.actualTarget.openDocumentLifetime) {
        const inventory = Context.get(services, HostSessionInventory);
        const ranOn = answer.actualTarget.openDocumentLifetime.key;
        let op = "inventory.session";
        yield* Effect.gen(function* () {
          yield* inventory.session(raw.scope);
          op = "inventory.document";
          yield* inventory.document(ranOn);
        }).pipe(
          Effect.catch(() => {
            const at = writer.capture.begin();
            return at === null
              ? Effect.void
              : writer.capture.stop(at, "unsupported", { site: "builtin", op });
          }),
        );
      }
      yield* sealed(root);
      return { answer };
    }).pipe(
      Effect.provideService(CurrentInputConsumption, root),
      Effect.provideService(HostNativeRead, Context.get(services, HostNativeRead)),
      Effect.ensuring(root.close),
    );
  });
  return {
    work,
    invocation,
    retainedCall,
    nativeCall,
    nativeBody,
    services,
    publications,
    history,
    asset,
  };
});

export type ReadOwnerOptions = NonNullable<Parameters<typeof makeReadOwner>[1]>;

export class ReadOwner extends Context.Service<
  ReadOwner,
  Effect.Success<ReturnType<typeof makeReadOwner>>
>()("pe/ReadOwner") {}

const readCoreRoutes = (
  inputs: HostInputContext["Service"],
  options: Parameters<typeof makeReadOwner>[1] = {},
) =>
  Layer.unwrap(
    Effect.gen(function* () {
      const reads = yield* makeReadOwner(inputs, options);
      return Layer.mergeAll(
        inputs.lane.kind === "recording"
          ? HttpRouter.add(
              ...requireHostMount("GET", "/captures/:asset", "File").address,
              (req) => {
                const sha =
                  new URL(req.url, "http://host").pathname
                    .split("/")
                    .at(-1)
                    ?.replace(/\.png$/, "") ?? "";
                return reads
                  .asset(sha)
                  .pipe(
                    Effect.map((bytes) =>
                      HttpServerResponse.uint8Array(bytes, { contentType: "image/png" }),
                    ),
                  );
              },
            )
          : Layer.empty,
        recordedPeRoutes(reads.work, reads.invocation, inputs),
        historyRoutes(reads.history),
        nativeReadResolveRoute,
        replayOperationCall(reads.retainedCall, reads.nativeCall),
      ).pipe(
        HttpRouter.provideRequest(
          Layer.succeedContext(Context.add(reads.services, HostInputContext, inputs)),
        ),
        Layer.provide(Layer.succeedContext(Context.add(reads.services, HostInputContext, inputs))),
      );
    }),
  );

export const readInputRoutes = (
  inputs: HostInputContext["Service"],
  options: Parameters<typeof makeReadOwner>[1] = {},
) =>
  Layer.mergeAll(
    readCoreRoutes(inputs, options),
    HttpRouter.add(...requireHostMount("*", "/*", "Reading").address, () => recordingCoverage),
  ).pipe(Layer.provide(httpProblems));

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
