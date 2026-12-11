import { nativeDispatchDeclaration } from "./native-declaration.ts";
import { isReadEffect } from "@pe/host-contracts/contracts";
import type { z } from "zod";
import type { RouteWorkspace } from "@pe/runtime";
import type {
  ActionAdmission,
  ActionStep,
  ActionReceipt,
  Basis,
  Caller,
  Claim,
  Command,
  Consumed,
  Footprint,
  WorkHandle,
  WorkKey,
  WorkPath,
  RouteStateSpec,
  ExecutionTarget,
  ReceiptTarget,
  CommandRefusal,
} from "@pe/host-contracts/agent";
import type { ActionExecution, Step } from "./action-execution.ts";
import type { RevitBridge } from "./bridge.ts";
import type { VerifiedNativeEvidence } from "./native-evidence.ts";
import { Effect } from "effect";
import { catalogCommandContext } from "./catalog-command-context.ts";

export class CommandRejected extends Error {
  constructor(
    readonly refusal: CommandRefusal,
    readonly status = 409,
    explanation?: string,
  ) {
    super(
      explanation ??
        ("message" in refusal
          ? refusal.message
          : refusal.kind === "stale_revision"
            ? `Work changed to r${refusal.live}`
            : refusal.kind === "claimed"
              ? "Another action has reserved this resource."
              : "Consumed input changed"),
    );
  }
}

/** Domain rejection says why. Only the engine and transport boundary know dispatch facts. */
export const refused = (message: string, code = "domain.refused") =>
  new CommandRejected({ kind: "domain", code, message });

/** An independently observed transport outcome, never a domain eligibility decision. */
/**
 * Promise work inside an owned attempt; a rejection stays the failure value it was. It keeps the
 * attempt's catalog command for the bridge reads that Promise code still makes.
 */
export const io = <A>(work: () => Promise<A>): Effect.Effect<A, unknown> =>
  Effect.tryPromise({
    try: () => {
      const command = catalogCommandContext.getStore();
      return command ? catalogCommandContext.run(command, work) : work();
    },
    catch: (error) => error,
  });

/** A native step's act: none for a catalogued read, else the action's one fenced act. */
export const actFor = (ctx: Pick<CommandContext, "act">, key: string) => {
  const operation = nativeDispatchDeclaration(key);
  return operation && isReadEffect(operation.effect) ? null : ctx.act();
};

/** One native step on the attempt fiber: the bridge's typed failures become the step's outcome. */
export const nativeStep = <A = unknown>(
  bridge: RevitBridge["Service"],
  target: {
    /** Named for a documentless step or to constrain a document to one attachment. */
    session?: string;
    /** The document a read step runs on; a write names it through `act`. */
    key?: import("@pe/host-contracts/agent").DocumentKey | null;
    /** The step's exact act; null only for a read or a target that names no document. */
    act: import("@pe/host-contracts/agent").DocumentActTarget | null;
  },
  key: string,
  input: unknown,
  requestId?: string,
): Effect.Effect<A, StepFailure> =>
  bridge
    .invoke(
      key,
      input,
      target.act,
      target.session,
      target.key ? { kind: "key", key: target.key, session: target.session } : { kind: "none" },
      requestId,
    )
    .pipe(
      Effect.map(({ value }) => value as A),
      Effect.mapError((error) =>
        error._tag === "BridgeError"
          ? new StepFailure(error.message, error.statusCode, error.outcome, error.evidence.result, {
              nativeOutcome: error.nativeCode,
              issues: error.evidence.issues ? [...error.evidence.issues] : undefined,
            })
          : new StepFailure(error.message, 503, "refused"),
      ),
    );

export class StepFailure extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly outcome: "refused" | "failed" | "cancelled" | "unknown",
    readonly result?: unknown,
    readonly details?: {
      nativeOutcome?: string;
      issues?: Extract<ActionStep, { state: "failed" }>["issues"];
    },
  ) {
    super(message);
  }
}

type WorkSpec<S extends z.ZodType = z.ZodType> = RouteStateSpec<S> & {
  editable: readonly WorkPath[];
};
interface WorkSelection<W> {
  /** Concrete cell paths, constrained at runtime by the tool's editable universe. */
  cells?: readonly WorkPath[];
  /** Freeze staged-cell membership in these declared ranges. */
  edits?: readonly WorkPath[];
  /** Non-cell facts used by this command. The first segment belongs to this Work schema. */
  facts?: readonly (readonly [keyof W & string, ...(string | number)[]])[];
}
/** Action-owned acquisition: the adapter carries the context. */
export interface CommandWorkReads {
  read(
    key: Parameters<RouteWorkspace["read"]>[0],
    route: string,
  ): ReturnType<RouteWorkspace["read"]>;
  view(
    key: Parameters<RouteWorkspace["view"]>[0],
    route: string,
  ): ReturnType<RouteWorkspace["view"]>;
}
export interface CommandContext {
  admission: ActionAdmission;
  caller: Caller;
  /**
   * The exact act every native step on this action's document carries (owner ruling 5), fenced
   * once by the journal: refused `missing`, `read-set` or `stale-fence` when there is none.
   */
  act(): import("@pe/host-contracts/agent").DocumentActTarget;
  basis: Basis | null;
  /** The same owner the journal gates and publishes. Throws only when a workless fixture uses it. */
  readonly work: CommandWorkReads & Pick<RouteWorkspace, "publish">;
  consumed: Consumed[];
  selectWork<S extends z.ZodType>(
    spec: WorkSpec<S>,
    handle: WorkHandle,
    select?: (
      doc: z.output<S>,
      cells: readonly { path: WorkPath; cell: import("@pe/host-contracts/agent").CellLike }[],
    ) => WorkSelection<z.output<S>>,
  ): Promise<z.output<S>>;
  read: { receipts(id?: string): ActionReceipt[] };
  /**
   * The command's clock and id leaves: an executor that stamps a time or mints an id asks here,
   * never `new Date()` or `randomUUID()`. Findings is the first consumer.
   * ponytail: no recorded-input kind yet. A recording refuses writes and the only consumer is a write
   * door, so nothing could replay one; add the `clock` and `id` kinds with the first recorded consumer.
   */
  readonly clock: { /** ISO time. */ now(): string };
  readonly ids: { mint(): string };
}
/** A binding can refine the crossing basis or inherit the one already admitted by the journal. */
export interface CommandBinding {
  refinement?: { basis: Basis | null };
  consumes?: Consumed[];
  claims?: Claim[];
  effects: Footprint;
  /** Read-only eligibility check before preparation; preparation still rechecks it. */
  preflight?(): Promise<void> | Effect.Effect<void, unknown>;
  /** Closes over already bound source facts. It runs after admission and never on resume. */
  prepare?(): Promise<unknown> | Effect.Effect<unknown, unknown>;
}
/** Compose native preparation on the attempt fiber while Promise-only bindings use the I/O edge. */
export const bindingStep = <A>(
  run: () => Promise<A> | Effect.Effect<A, unknown> | undefined,
): Effect.Effect<A | undefined, unknown> =>
  Effect.suspend(() => {
    const step = run();
    return Effect.isEffect(step) ? step : io(async () => step);
  });

export type StepRecovery = (
  step: ActionStep,
  prepared: unknown,
  target: ReceiptTarget,
) => Promise<{
  step: ActionStep;
  evidence: unknown;
  wireEvidence?: VerifiedNativeEvidence;
  observation?: Extract<import("@pe/host-contracts/agent").ReceiptFact, { kind: "native" }>;
}>;

/** A succeeded external step as the journal recorded it: the only input a retirement reads. */
export type RecordedOutcome = {
  readonly kind: "file" | "native";
  readonly key: string;
  readonly input: unknown;
  readonly result: unknown;
};
/** Consumed Work cells a proven external outcome lets the journal retire, conditionally. */
export type Retirement = {
  readonly work: WorkKey;
  readonly route: string;
  readonly paths: readonly WorkPath[];
};
/**
 * A pure function of recorded data (WorkCommit.tla RetiresAfterCrash). The journal evaluates it
 * when the live answer commits and stores its output. Recovery reads that output.
 */
export type RetirementDeclaration<P = unknown> = (
  prepared: P,
  outcomes: readonly RecordedOutcome[],
  input: Record<string, unknown>,
) => readonly Retirement[];

/** One stable executor per command. Only bind creates invocation-local closures. */
export interface CommandExecutor {
  /** A preview binds and seals the request without running its executor. */
  readonly sealOnly?: true;
  definition: Command | ((context: CommandContext) => Command | Promise<Command>);
  prepared: z.ZodType;
  /** Producer-owned semantic projection; acquisition envelopes never enter a write seal. */
  sealInput?: z.ZodType;
  seal?(prepared: unknown): { request: unknown; evidence?: unknown };
  bind(context: CommandContext): Promise<CommandBinding>;
  /** Runs on the journal-owned attempt fiber (ADR 0029 rule 10). */
  run(context: CommandContext, execution: ActionExecution): Step<unknown>;
  recover?: StepRecovery;
  /** Set only by `workWriteBoundary`: the executor derives, seals and rechecks against Work. */
  boundary?: "work";
  /** What the command retires once its external writes are proven. */
  retire?: RetirementDeclaration;
  /** `op.cancel` for a dispatched native step; the journal forks it into its own scope. */
  cancel?(requestId: string): Effect.Effect<unknown, unknown>;
}
export type CommandRegistry = (key: string) => CommandExecutor;
/** Type erasure occurs here after the journal validates the command and preparation schemas. */
export function command<C extends Command, S extends z.ZodType>(
  definition: C,
  prepared: S,
  implementation: Omit<
    CommandExecutor,
    "definition" | "prepared" | "bind" | "run" | "recover" | "seal" | "retire"
  > & {
    seal?(prepared: z.output<S>): { request: unknown; evidence?: unknown };
    retire?: RetirementDeclaration<z.output<S>>;
    bind(
      context: Omit<CommandContext, "admission"> & {
        admission: Omit<ActionAdmission, "input"> & { input: AuthoredInput<C> };
      },
    ): Promise<CommandBinding>;
    run(
      context: Omit<CommandContext, "admission"> & {
        admission: Omit<ActionAdmission, "input"> & { input: AuthoredInput<C> };
      },
      execution: Omit<ActionExecution, "prepared"> & { readonly prepared: z.output<S> },
    ): Step<unknown>;
    recover?(
      step: ActionStep,
      prepared: z.output<S>,
      target: ExecutionTarget,
    ): ReturnType<StepRecovery>;
  },
): CommandExecutor {
  return {
    definition,
    prepared,
    sealInput: implementation.seal ? prepared : undefined,
    ...implementation,
  } as CommandExecutor;
}

type AuthoredInput<C extends Command> = C extends { authoredInput: infer S extends z.ZodType }
  ? z.output<S> & { work: WorkHandle }
  : z.output<C["input"]>;
