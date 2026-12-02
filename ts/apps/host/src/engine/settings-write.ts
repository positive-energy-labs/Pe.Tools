import { Effect, Schema, type Semaphore } from "effect";

export class SettingsWriteTimeout extends Schema.TaggedError<SettingsWriteTimeout>()(
  "SettingsWriteTimeout",
  { stage: Schema.Literals(["waiting", "saving"]) },
) {}

export class GatewaySaveDeadline extends Schema.TaggedError<GatewaySaveDeadline>()(
  "GatewaySaveDeadline",
  { committed: Schema.Boolean },
) {}

export const withSettingsWrite = <A, E, R>(
  lock: Semaphore.Semaphore,
  work: Effect.Effect<A, E, R>,
) =>
  Effect.suspend(() => {
    let acquired = false;
    return Effect.raceFirst(
      lock.withPermit(
        Effect.sync(() => {
          acquired = true;
        }).pipe(
          Effect.andThen(work),
          Effect.timeoutOrElse({
            duration: "45 seconds",
            orElse: () => new SettingsWriteTimeout({ stage: "saving" }),
          }),
        ),
      ),
      Effect.sleep("10 seconds").pipe(
        Effect.andThen(
          Effect.suspend(() =>
            acquired ? Effect.never : new SettingsWriteTimeout({ stage: "waiting" }),
          ),
        ),
      ),
    );
  });
