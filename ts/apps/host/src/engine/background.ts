import { Cause, Effect, Schema } from "effect";
import type { SessionEngine } from "./engine.ts";
import { makeGatewayModelReader } from "./gateway-models.ts";
import { openHostEngine, type InferencePlan } from "./production.ts";

export type SessionEnginePort = Pick<
  SessionEngine,
  "handle" | "assets" | "observeRoster" | "observeSession" | "observeModels" | "observeCommands"
> & {
  readSession(
    ref: Parameters<SessionEngine["readSession"]>[0],
  ): Effect.Effect<Effect.Success<ReturnType<SessionEngine["readSession"]>>, unknown>;
};

export class EngineUnavailable extends Schema.TaggedError<EngineUnavailable>()(
  "EngineUnavailable",
  {},
) {}

const error = "The session engine is unavailable.";
const unavailable = Effect.succeed({ ok: false, refusal: "unavailable", detail: error } as const);

export const startHostEngine = Effect.fn("T3Engine.startHost")(function* (base: string) {
  const reader = yield* Effect.cached(Effect.suspend(makeGatewayModelReader));
  const gatewayModels = (gateway: string) => Effect.flatMap(reader, (read) => read(gateway));
  type RunningEngine = Effect.Success<ReturnType<typeof openHostEngine>>;
  let ready: RunningEngine | undefined;
  let ended = false;
  let checking = false;
  let inFlight = 0;
  const observers = new Set<(engine: SessionEngine | undefined) => void>();
  yield* Effect.forkScoped(
    Effect.gen(function* () {
      let plan: InferencePlan | undefined;
      while (true) {
        plan = yield* Effect.scoped(
          Effect.gen(function* () {
            const engine = yield* openHostEngine(base, gatewayModels, plan);
            ready = engine;
            for (const observe of observers) observe(engine);
            while (true) {
              yield* Effect.sleep("2 seconds");
              const desired = yield* engine.reconcile().pipe(Effect.orElseSucceed(() => undefined));
              if (!desired || inFlight) continue;
              checking = true;
              const idle = yield* engine.canRecycle();
              if (!idle) {
                checking = false;
                continue;
              }
              if (desired.kind === "models") {
                // A provider config write replaces the driver. Keep the same idle gate as a route change.
                yield* desired.apply.pipe(Effect.ignore);
                checking = false;
                continue;
              }
              checking = false;
              ready = undefined;
              for (const observe of observers) observe(undefined);
              return desired.plan;
            }
          }),
        );
      }
    }).pipe(
      Effect.catchCause((cause) =>
        Cause.hasInterruptsOnly(cause)
          ? Effect.void
          : Effect.logWarning("T3 could not start. Agent sessions and settings are unavailable."),
      ),
      Effect.ensuring(
        Effect.sync(() => {
          ready = undefined;
          ended = true;
          for (const observe of observers) observe(undefined);
        }),
      ),
    ),
  );

  function observe<A>(
    emit: (value: A | { readonly error: string }) => void,
    attach: (engine: SessionEngine) => () => void,
  ) {
    if (ended) {
      emit({ error });
      return () => {};
    }
    let release: (() => void) | undefined;
    const start = (engine: SessionEngine | undefined) => {
      release?.();
      release = engine ? attach(engine) : undefined;
      if (!engine) emit({ error });
    };
    observers.add(start);
    start(ready);
    return () => {
      observers.delete(start);
      release?.();
    };
  }

  const dispatch = <A>(act: (owner: SessionEngine) => Effect.Effect<A>) =>
    Effect.suspend((): Effect.Effect<A | Effect.Success<typeof unavailable>> => {
      if (!ready || checking) return unavailable;
      inFlight++;
      return act(ready).pipe(
        Effect.ensuring(
          Effect.sync(() => {
            inFlight--;
          }),
        ),
      );
    });

  const engine: SessionEnginePort = {
    handle: {
      send: (input) => dispatch((owner) => owner.handle.send(input)),
      cancel: (input) => dispatch((owner) => owner.handle.cancel(input)),
      fork: (input) => dispatch((owner) => owner.handle.fork(input)),
      setModel: (input) => dispatch((owner) => owner.handle.setModel(input)),
      organize: (input) => dispatch((owner) => owner.handle.organize(input)),
      editQueued: (input) => dispatch((owner) => owner.handle.editQueued(input)),
      promoteQueued: (input) => dispatch((owner) => owner.handle.promoteQueued(input)),
    },
    assets: { stage: (input) => Effect.suspend(() => ready?.assets.stage(input) ?? unavailable) },
    observeRoster: (emit) => observe(emit, (owner) => owner.observeRoster(emit)),
    observeModels: (emit) => observe(emit, (owner) => owner.observeModels(emit)),
    observeCommands: (id, emit) => observe(emit, (owner) => owner.observeCommands(id, emit)),
    observeSession: (ref, emit) => observe(emit, (owner) => owner.observeSession(ref, emit)),
    readSession: (ref) =>
      Effect.suspend(
        (): ReturnType<SessionEnginePort["readSession"]> =>
          ready ? ready.readSession(ref) : new EngineUnavailable(),
      ),
  };
  return {
    engine,
    gatewayModels,
    settings: () => ready?.settings,
    providers: () => ready?.providers,
  };
});
