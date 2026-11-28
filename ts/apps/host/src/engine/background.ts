import { Cause, Effect, Schema } from "effect";
import type { SessionEngine } from "./engine.ts";
import { openHostEngine } from "./production.ts";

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
  let ready: SessionEngine | undefined;
  let ended = false;
  const waiting = new Set<(engine: SessionEngine) => void>();
  yield* Effect.forkScoped(
    Effect.scoped(
      Effect.gen(function* () {
        const engine = yield* openHostEngine(base);
        ready = engine;
        for (const observe of waiting) observe(engine);
        waiting.clear();
        return yield* Effect.never;
      }),
    ).pipe(
      Effect.catchCause((cause) =>
        Cause.hasInterruptsOnly(cause)
          ? Effect.void
          : Effect.logWarning("T3 could not start. Agent sessions and settings are unavailable."),
      ),
      Effect.ensuring(
        Effect.sync(() => {
          ready = undefined;
          ended = true;
          waiting.clear();
        }),
      ),
    ),
  );

  function observe<A>(
    emit: (value: A | { readonly error: string }) => void,
    attach: (engine: SessionEngine) => () => void,
  ) {
    if (ready) return attach(ready);
    if (ended) {
      emit({ error });
      return () => {};
    }
    let release: (() => void) | undefined;
    const start = (engine: SessionEngine) => {
      release = attach(engine);
    };
    waiting.add(start);
    emit({ error });
    return () => {
      waiting.delete(start);
      release?.();
    };
  }

  const engine: SessionEnginePort = {
    handle: {
      send: (input) => Effect.suspend(() => ready?.handle.send(input) ?? unavailable),
      cancel: (input) => Effect.suspend(() => ready?.handle.cancel(input) ?? unavailable),
      fork: (input) => Effect.suspend(() => ready?.handle.fork(input) ?? unavailable),
      setModel: (input) => Effect.suspend(() => ready?.handle.setModel(input) ?? unavailable),
      organize: (input) => Effect.suspend(() => ready?.handle.organize(input) ?? unavailable),
      editQueued: (input) => Effect.suspend(() => ready?.handle.editQueued(input) ?? unavailable),
      promoteQueued: (input) =>
        Effect.suspend(() => ready?.handle.promoteQueued(input) ?? unavailable),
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
  return { engine, settings: () => ready?.settings, providers: () => ready?.providers };
});
