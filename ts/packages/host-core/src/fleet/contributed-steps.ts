import { Effect, Option, Stream, type Duration } from "effect";
import {
  HostContributions,
  type AttemptOutcome,
  type RevitSessionRef,
  type StepContribution,
} from "../ports.ts";
import { RevitFleet } from "../services.ts";

export interface ContributedStepDispatchInput {
  readonly kind: string;
  readonly requestId: string;
  readonly key: string;
  readonly input: unknown;
}

/**
 * Portable coordinator over `HostContributions.steps` (e.g. `pe-revit-cli` / `revit-launch`)
 * paired with `RevitFleet` roster arrival observation.
 */
export interface ContributedStepsClient {
  /** Registered contributed step kinds from `HostContributions.steps`. */
  readonly kinds: ReadonlyArray<string>;
  /** Look up a contributed `StepContribution` runner by `kind`. */
  readonly lookup: (kind: string) => Option.Option<StepContribution>;
  /** Dispatch a contributed step; returns `refused` when no runner owns `kind`. */
  readonly dispatch: (step: ContributedStepDispatchInput) => Effect.Effect<AttemptOutcome>;
  /** Recovery read for a contributed step; never re-dispatches. */
  readonly opState: (kind: string, requestId: string) => Effect.Effect<AttemptOutcome>;
  /** Forward cancellation to the contributed runner for `kind` (no-op if absent). */
  readonly cancel: (kind: string, requestId: string) => Effect.Effect<void>;
  /**
   * Wait reactively on `RevitFleet.events` (zero polling / zero `Effect.yieldNow`) until a
   * matching `RevitSessionRef` appears in the roster, or `options.timeout` elapses.
   */
  readonly awaitSession: (
    predicate: (session: RevitSessionRef) => boolean,
    options?: { readonly timeout?: Duration.Input },
  ) => Effect.Effect<Option.Option<RevitSessionRef>>;
  /**
   * Dispatch a session-launching contributed step and, on `succeeded`, wait reactively on the
   * fleet roster stream for the launched Revit session to connect.
   */
  readonly launchAndAwaitSession: (
    step: ContributedStepDispatchInput,
    match: (session: RevitSessionRef, result: unknown) => boolean,
    options?: { readonly timeout?: Duration.Input },
  ) => Effect.Effect<{
    readonly outcome: AttemptOutcome;
    readonly session: Option.Option<RevitSessionRef>;
  }>;
}

/** Build a `ContributedStepsClient` from `HostContributions.steps` and `RevitFleet`. */
export const makeContributedSteps: Effect.Effect<
  ContributedStepsClient,
  never,
  HostContributions | RevitFleet
> = Effect.gen(function* () {
  const contributions = yield* HostContributions;
  const fleet = yield* RevitFleet;

  const byKind = new Map<string, StepContribution>(
    contributions.steps.map((step) => [step.kind, step]),
  );
  const kinds: ReadonlyArray<string> = [...byKind.keys()];

  const lookup = (kind: string): Option.Option<StepContribution> => {
    const runner = byKind.get(kind);
    return runner ? Option.some(runner) : Option.none();
  };

  const dispatch = Effect.fn("ContributedSteps.dispatch")(function* (
    step: ContributedStepDispatchInput,
  ): Effect.fn.Return<AttemptOutcome> {
    const runner = byKind.get(step.kind);
    if (!runner) {
      return {
        kind: "refused",
        message: `No contributed step runner is registered for '${step.kind}'.`,
      };
    }
    return yield* runner.dispatch({
      requestId: step.requestId,
      key: step.key,
      input: step.input,
    });
  });

  const opState = Effect.fn("ContributedSteps.opState")(function* (
    kind: string,
    requestId: string,
  ): Effect.fn.Return<AttemptOutcome> {
    const runner = byKind.get(kind);
    if (!runner) {
      return {
        kind: "refused",
        message: `No contributed step runner is registered for '${kind}'.`,
      };
    }
    return yield* runner.opState(requestId);
  });

  const cancel = Effect.fn("ContributedSteps.cancel")(function* (kind: string, requestId: string) {
    const runner = byKind.get(kind);
    if (!runner) return;
    yield* runner.cancel(requestId);
  });

  const awaitSession = Effect.fn("ContributedSteps.awaitSession")(function* (
    predicate: (session: RevitSessionRef) => boolean,
    options?: { readonly timeout?: Duration.Input },
  ): Effect.fn.Return<Option.Option<RevitSessionRef>> {
    const match = fleet.events.pipe(
      Stream.flatMap((event) => {
        if (event.type !== "roster") return Stream.empty;
        const found = event.roster.sessions.find(predicate);
        return found ? Stream.make(found) : Stream.empty;
      }),
      Stream.runHead,
    );
    if (options?.timeout === undefined) {
      return yield* match;
    }
    const timed = yield* match.pipe(Effect.timeoutOption(options.timeout));
    return Option.flatten(timed);
  });

  const launchAndAwaitSession = Effect.fn("ContributedSteps.launchAndAwaitSession")(function* (
    step: ContributedStepDispatchInput,
    match: (session: RevitSessionRef, result: unknown) => boolean,
    options?: { readonly timeout?: Duration.Input },
  ) {
    const outcome = yield* dispatch(step);
    if (outcome.kind !== "succeeded") {
      return { outcome, session: Option.none<RevitSessionRef>() };
    }
    const session = yield* awaitSession((ref) => match(ref, outcome.result), options);
    return { outcome, session };
  });

  return {
    kinds,
    lookup,
    dispatch,
    opState,
    cancel,
    awaitSession,
    launchAndAwaitSession,
  };
});
