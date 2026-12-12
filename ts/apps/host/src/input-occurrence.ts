import { randomUUID } from "node:crypto";
import type { InputConsumption, ReadSetId } from "@pe/host-internal/input-occurrence";
import type { ConsumerRecipe, HostInputLane } from "@pe/host-internal/input-recording";
import { InvalidRead } from "@pe/host-internal/read-errors";
import { Context, Effect, Layer, Result } from "effect";

/**
 * Retired ADR 0031 read-set tracker. Provides lightweight live evaluation ids for `builtin-inputs.ts`
 * until `w2-read-door-and-products` deletes `builtin-inputs.ts`.
 */
const retired = () =>
  new InvalidRead({
    message: "ADR 0031 input occurrence tracking is retired",
    status: 409,
    problem: "recording.retired",
  });

const makeLiveConsumption = (recipe: ConsumerRecipe): InputConsumption => {
  const id = randomUUID() as ReadSetId;
  const self: InputConsumption = {
    id,
    recipe,
    child: (childRecipe) => Result.succeed(makeLiveConsumption(childRecipe)),
    start: (input, scope) =>
      Result.succeed({
        occurrence: { readSet: id, input, scope, start: 0 },
        selected: Effect.fail(retired()),
        observed: () => Effect.void,
      }),
    linkTaking: () => Effect.void,
    taking: () => Effect.fail(retired()),
    linkReadSet: () => Effect.void,
    dependency: () => Effect.fail(retired()),
    exportBasis: () => Effect.void,
    seal: Effect.void,
    close: Effect.void,
  };
  return self;
};

export class HostInputReadSets extends Context.Service<
  HostInputReadSets,
  {
    readonly open: (
      recipe: ConsumerRecipe,
      id: ReadSetId | { readonly takingId: string } | null,
    ) => Effect.Effect<InputConsumption, InvalidRead>;
  }
>()("pe/HostInputReadSets") {
  static readonly layer = (lane: HostInputLane) =>
    Layer.succeed(HostInputReadSets, {
      open: (recipe) =>
        lane.kind === "live" ? Effect.succeed(makeLiveConsumption(recipe)) : Effect.fail(retired()),
    });
}
