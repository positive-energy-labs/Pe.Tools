import { Context, Effect, Result } from "effect";
import type { InvalidRead } from "./read-errors.ts";
import type { ConsumerRecipe, RecordedInput, TakingObserver } from "./input-recording.ts";

declare const readSetBrand: unique symbol;
/** Retired ADR 0031 read-set id type retained only for Wave 3/4 sibling compilation. */
export type ReadSetId = string & { readonly [readSetBrand]: "ReadSetId" };

export interface InputOccurrence {
  readonly readSet: ReadSetId;
  readonly input: RecordedInput;
  readonly scope: string;
  readonly start: number;
}

export interface InputAttempt {
  readonly occurrence: InputOccurrence;
  readonly selected: Effect.Effect<string, InvalidRead>;
  readonly observed: TakingObserver;
}

export interface InputConsumption {
  readonly id: ReadSetId;
  readonly recipe: ConsumerRecipe;
  readonly child: (recipe: ConsumerRecipe) => Result.Result<InputConsumption, InvalidRead>;
  readonly start: (input: RecordedInput, scope: string) => Result.Result<InputAttempt, InvalidRead>;
  readonly linkTaking: (name: string, takingId: string) => Effect.Effect<void, InvalidRead>;
  readonly taking: (name: string) => Effect.Effect<string, InvalidRead>;
  readonly linkReadSet: (name: string, id: ReadSetId) => Effect.Effect<void, InvalidRead>;
  readonly dependency: (name: string) => Effect.Effect<ReadSetId, InvalidRead>;
  readonly exportBasis: (
    contract: { readonly key: string },
    basis: string,
  ) => Effect.Effect<void, InvalidRead>;
  readonly seal: Effect.Effect<void, InvalidRead>;
  readonly close: Effect.Effect<void>;
}

export class CurrentInputConsumption extends Context.Service<
  CurrentInputConsumption,
  InputConsumption
>()("pe/CurrentInputConsumption") {}
