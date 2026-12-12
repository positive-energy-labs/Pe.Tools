import {
  RunRegistry,
  writer,
  type Refused,
  type WorkRead,
  type WorkRoutes,
  type WorkWrite,
} from "@pe/host-core";
import { FeedDepsNoopLayer } from "@pe/host-core/reads";
import type { WorkStore, WorkStoreWrite, WorkWriter } from "@pe/runtime";
import { Effect } from "effect";

/**
 * The door's `WorkStore` over core `WorkRead`/`WorkWrite`: the one Work owner. Each door write
 * re-mints its admitted identity as a `Writer` (the read-only and run checks run again), so the
 * edit records the real author (P-088) and the run gate holds inside the core transaction.
 */
export function coreWorkStore(
  core: {
    readonly workRead: WorkRead["Service"];
    readonly workWrite: WorkWrite["Service"];
    readonly workRoutes: WorkRoutes["Service"];
    readonly runs: RunRegistry["Service"];
  },
  run: <A, E>(effect: Effect.Effect<A, E>) => Promise<A>,
): WorkStore {
  const { workRead, workWrite, workRoutes, runs } = core;
  const as = (identity: WorkWriter) =>
    writer({
      requestId: identity.requestId,
      caller: identity.caller,
      readOnly: identity.readOnly,
    }).pipe(Effect.provideService(RunRegistry, runs));
  const written = (
    effect: Effect.Effect<{ readonly doc: unknown; readonly revision: number }, Refused>,
  ): Promise<WorkStoreWrite> =>
    run(
      effect.pipe(
        Effect.map(({ doc, revision }): WorkStoreWrite => ({ ok: true, doc, revision })),
        Effect.catchTag("Refused", ({ problem, message, status }) =>
          Effect.succeed<WorkStoreWrite>({ ok: false, problem, message, status }),
        ),
      ),
    );
  const read = <A>(effect: Effect.Effect<A, Refused, never>) => run(effect);
  return {
    read: (key) => read(workRead.get(key).pipe(Effect.provide(FeedDepsNoopLayer))),
    history: (key) => read(workRead.history(key).pipe(Effect.provide(FeedDepsNoopLayer))),
    put: (key, update, identity) =>
      written(Effect.flatMap(as(identity), (by) => workWrite.put(key, update, by))),
    restore: (key, options, identity) =>
      written(Effect.flatMap(as(identity), (by) => workWrite.undo(key, by, options))),
    list: () => read(workRead.list),
    move: (input) => read(workWrite.move(input)),
    landedMoves: () => read(workRead.landedMoves),
    settleMove: (lineage) => read(workWrite.settleMove(lineage)),
    retireRoutes: (routes) => read(workWrite.retireRoutes(routes)),
    register: (route, rules) => workRoutes.register(route, rules),
  };
}
