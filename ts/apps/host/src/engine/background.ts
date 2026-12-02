import { Cause, Effect, Schema } from "effect";
import type { SessionEngine } from "./engine.ts";
import { makeGatewayModelReader } from "./gateway-models.ts";
import { openHostEngine } from "./production.ts";
import { engineDiagnostics } from "./diagnostic.ts";
import { laneRoute } from "./lanes.ts";
import type { Lanes } from "@pe/agent-contracts/pea-session";

export type SessionEnginePort = Pick<
  SessionEngine,
  "handle" | "assets" | "observeRoster" | "observeSession" | "observeLanes" | "observeCommands"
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
const checkingLanes: Lanes = {
  lanes: (["codex", "claude"] as const).map((name) => ({
    ...laneRoute(name, { gateway: "", credential: "subscription" }).lane,
    state: { is: "checking" },
  })),
};

export const startHostEngine = Effect.fn("T3Engine.startHost")(function* (base: string) {
  const gatewayModels = yield* makeGatewayModelReader();
  type RunningEngine = Effect.Success<ReturnType<typeof openHostEngine>>;
  let ready: RunningEngine | undefined;
  let ended = false;
  const status = () =>
    ready ? ("ready" as const) : ended ? ("failed" as const) : ("checking" as const);
  const observers = new Set<(engine: SessionEngine | undefined) => void>();
  yield* Effect.forkScoped(
    Effect.gen(function* () {
      const engine = yield* openHostEngine(base, gatewayModels).pipe(Effect.timeout("60 seconds"));
      ready = engine;
      for (const observe of observers) observe(engine);
      while (true) {
        yield* Effect.sleep("2 seconds");
        yield* engine.reconcile().pipe(Effect.ignore);
      }
    }).pipe(
      Effect.scoped,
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
    pending?: A,
  ) {
    if (ended) {
      emit({ error });
      return () => {};
    }
    let release: (() => void) | undefined;
    const start = (engine: SessionEngine | undefined) => {
      release?.();
      release = engine ? attach(engine) : undefined;
      if (!engine) emit(status() === "checking" && pending !== undefined ? pending : { error });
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
      return ready ? act(ready) : unavailable;
    });

  const engine: SessionEnginePort = {
    handle: {
      send: (input) =>
        Effect.suspend(() =>
          ready
            ? ready.handle.send(input)
            : engineDiagnostics
                .event("send", {
                  sessionId: input.session,
                  setupId: input.model?.lane,
                  model: input.model?.model,
                  outcome: "refused",
                  cause: "engine-unavailable",
                })
                .pipe(Effect.andThen(unavailable)),
        ),
      cancel: (input) => dispatch((owner) => owner.handle.cancel(input)),
      fork: (input) => dispatch((owner) => owner.handle.fork(input)),
      setModel: (input) =>
        Effect.suspend(() =>
          ready
            ? ready.handle.setModel(input)
            : input.session === undefined
              ? engineDiagnostics
                  .event("settings-act", {
                    act: "set-default",
                    setupId: input.lane,
                    model: input.model,
                    outcome: "refused",
                    cause: "engine-unavailable",
                  })
                  .pipe(Effect.andThen(unavailable))
              : unavailable,
        ),
      organize: (input) => dispatch((owner) => owner.handle.organize(input)),
    },
    assets: { stage: (input) => Effect.suspend(() => ready?.assets.stage(input) ?? unavailable) },
    observeRoster: (emit) => observe(emit, (owner) => owner.observeRoster(emit)),
    observeLanes: (emit) => observe(emit, (owner) => owner.observeLanes(emit), checkingLanes),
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
    status,
    settings: () => ready?.settings,
    providers: () => ready?.providers,
  };
});
