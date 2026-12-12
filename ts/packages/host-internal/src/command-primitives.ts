/**
 * Portable command execution primitives over `@pe/host-core`'s `RevitFleet` and `HeavyReadCache`
 * structural contracts (ZERO Node builtins so product hosts stay neutral-bundle clean).
 */
import { isReadEffect } from "@pe/host-contracts/contracts";
import {
  sameOpenFence,
  type ActionAdmission,
  type ActionReceipt,
  type ActionStep,
  type Basis,
  type Caller,
  type CellLike,
  type Claim,
  type Command,
  type CommandRefusal,
  type Consumed,
  type DocumentActTarget,
  type DocumentKey,
  type ExecutionTarget,
  type Footprint,
  type OpenFence,
  type ReceiptTarget,
  type RouteStateSpec,
  type WorkHandle,
  type WorkKey,
  type WorkPath,
} from "@pe/host-contracts/agent";
import type { RouteWorkspace } from "@pe/runtime";
import { type Brand, Effect, type Option } from "effect";
import type { z } from "zod";
import type { ActionExecution, Step } from "./action-execution.ts";
import { nativeDispatchDeclaration } from "./native-declaration.ts";
import type { VerifiedNativeEvidence } from "./native-evidence.ts";

/** Matches `@pe/host-core`'s `Sha256` brand identically (both use Effect's `Brand.Brand<"Sha256">`). */
export type CommandSha256 = string & Brand.Brand<"Sha256">;

/** Pure JS sync SHA-256 (FIPS 180-4) so `nativeStep` stays 100% Node-free in neutral bundles. */
const shaEncoder = new TextEncoder();
const rotr = (x: number, n: number) => (x >>> n) | (x << (32 - n));
const SHA_INITIAL = [
  0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19,
];
const SHA_ROUND = Uint32Array.from([
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
  0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
  0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
  0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
  0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
  0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
]);

export function commandSha256Hex(input: Uint8Array | string): CommandSha256 {
  const bytes = typeof input === "string" ? shaEncoder.encode(input) : input;
  const blocks = Math.ceil((bytes.length + 9) / 64);
  const padded = new Uint8Array(blocks * 64);
  padded.set(bytes);
  padded[bytes.length] = 0x80;
  const view = new DataView(padded.buffer);
  const bits = bytes.length * 8;
  view.setUint32(padded.length - 8, Math.floor(bits / 0x1_0000_0000));
  view.setUint32(padded.length - 4, bits >>> 0);
  const h = Uint32Array.from(SHA_INITIAL);
  const w = new Uint32Array(64);
  for (let offset = 0; offset < padded.length; offset += 64) {
    for (let t = 0; t < 16; t++) w[t] = view.getUint32(offset + t * 4);
    for (let t = 16; t < 64; t++) {
      const w15 = w[t - 15]!;
      const w2 = w[t - 2]!;
      const s0 = rotr(w15, 7) ^ rotr(w15, 18) ^ (w15 >>> 3);
      const s1 = rotr(w2, 17) ^ rotr(w2, 19) ^ (w2 >>> 10);
      w[t] = (w[t - 16]! + s0 + w[t - 7]! + s1) | 0;
    }
    let [a, b, c, d, e, f, g, hh] = h;
    for (let t = 0; t < 64; t++) {
      const t1 =
        (hh! +
          (rotr(e!, 6) ^ rotr(e!, 11) ^ rotr(e!, 25)) +
          ((e! & f!) ^ (~e! & g!)) +
          SHA_ROUND[t]! +
          w[t]!) |
        0;
      const t2 =
        ((rotr(a!, 2) ^ rotr(a!, 13) ^ rotr(a!, 22)) + ((a! & b!) ^ (a! & c!) ^ (b! & c!))) | 0;
      hh = g;
      g = f;
      f = e;
      e = (d! + t1) | 0;
      d = c;
      c = b;
      b = a;
      a = (t1 + t2) | 0;
    }
    h[0] = (h[0]! + a!) | 0;
    h[1] = (h[1]! + b!) | 0;
    h[2] = (h[2]! + c!) | 0;
    h[3] = (h[3]! + d!) | 0;
    h[4] = (h[4]! + e!) | 0;
    h[5] = (h[5]! + f!) | 0;
    h[6] = (h[6]! + g!) | 0;
    h[7] = (h[7]! + hh!) | 0;
  }
  let hex = "";
  for (const word of h) hex += word.toString(16).padStart(8, "0");
  return hex as CommandSha256;
}

/** Structural contract matching `@pe/host-core`'s `RevitSessionRef`. */
export interface CommandFleetSessionRef {
  readonly sessionId: string;
  readonly process: {
    readonly id: number;
    readonly startUtcUnixMs: number;
    readonly instanceId: string;
  };
  readonly year: number;
  readonly sdkSessionId: string | null;
  readonly buildStamp: string | null;
  readonly selector: {
    readonly lane: string | null;
    readonly serviceName: string | null;
    readonly sourceRoot: string | null;
    readonly installedRoot: string | null;
  };
}

/** Structural contract matching `@pe/host-core`'s `FleetDocument`. */
export interface CommandFleetDocument {
  readonly sessionId: string;
  readonly act: DocumentActTarget;
  readonly title: string;
  readonly isActive: boolean;
  readonly changeRevision: number;
  readonly isFamilyDocument?: boolean;
}

/** Structural contract matching `@pe/host-core`'s `FleetRoster`. */
export interface CommandFleetRoster {
  readonly sessions: ReadonlyArray<CommandFleetSessionRef>;
  readonly documents: ReadonlyArray<CommandFleetDocument>;
  readonly complete: boolean;
}

/** Structural contract matching `@pe/host-core`'s `AttemptOutcome`. */
export type CommandAttemptOutcome =
  | { readonly kind: "succeeded"; readonly result: unknown }
  | {
      readonly kind: "failed";
      readonly status: number;
      readonly message: string;
      readonly payload?: unknown;
    }
  | { readonly kind: "refused"; readonly message: string }
  | { readonly kind: "cancelled"; readonly notDispatched?: true }
  | { readonly kind: "unknown"; readonly dispatched: boolean; readonly message: string };

/** Structural contract matching `@pe/host-core`'s `Dispatched`. */
export interface CommandDispatched {
  readonly outcome: CommandAttemptOutcome;
  readonly ranOn: DocumentActTarget | null;
  readonly evidence: { readonly sha256: CommandSha256; readonly sizeBytes: number } | null;
}

/** Structural contract matching `@pe/host-core`'s `RevitFleet["Service"]`. */
export interface CommandFleet {
  readonly roster: Effect.Effect<CommandFleetRoster>;
  readonly dispatch: (attempt: {
    readonly requestId: string;
    readonly intentSha: CommandSha256;
    readonly sessionId: string;
    readonly key: string;
    readonly body: unknown;
    readonly target: DocumentActTarget | null;
    readonly via: string | null;
  }) => Effect.Effect<CommandDispatched>;
  readonly opState: (sessionId: string, requestId: string) => Effect.Effect<CommandDispatched>;
  readonly cancel: (requestId: string) => Effect.Effect<void>;
}

/** Structural contract matching `@pe/host-core`'s `HeavyReadCache["Service"]`. */
export interface CommandCache {
  readonly invalidateScope: (scope: string, kind?: string) => Effect.Effect<number>;
  readonly get: <A>(
    key: { readonly kind: string; readonly scope: string; readonly digest: CommandSha256 },
    codec: { readonly encode: (v: A) => Uint8Array; readonly decode: (b: Uint8Array) => A },
  ) => Effect.Effect<
    Option.Option<{
      readonly value: A;
      readonly blob: { readonly sha256: CommandSha256; readonly sizeBytes: number };
      readonly reused: boolean;
    }>
  >;
  readonly put: <A>(
    key: { readonly kind: string; readonly scope: string; readonly digest: CommandSha256 },
    codec: { readonly encode: (v: A) => Uint8Array; readonly decode: (b: Uint8Array) => A },
    value: A,
  ) => Effect.Effect<
    {
      readonly value: A;
      readonly blob: { readonly sha256: CommandSha256; readonly sizeBytes: number };
      readonly reused: boolean;
    },
    unknown
  >;
  readonly latest: <A>(
    kind: string,
    scope: string,
    codec: { readonly encode: (v: A) => Uint8Array; readonly decode: (b: Uint8Array) => A },
  ) => Effect.Effect<
    Option.Option<{
      readonly value: A;
      readonly blob: { readonly sha256: CommandSha256; readonly sizeBytes: number };
      readonly reused: boolean;
      readonly digest: CommandSha256;
    }>
  >;
}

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

/** Domain rejection says why. Only the journal and transport boundary know dispatch facts. */
export const refused = (message: string, code = "domain.refused") =>
  new CommandRejected({ kind: "domain", code, message });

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

/** Promise work inside an owned attempt; a rejection stays the failure value it was. */
export const io = <A>(work: () => Promise<A>): Effect.Effect<A, unknown> =>
  Effect.tryPromise({
    try: work,
    catch: (error) => error,
  });

/** Find the unique open document row in a `FleetRoster` matching `key` (and optional fence/session). */
export function fleetRosterRow(
  roster: CommandFleetRoster,
  key: DocumentKey,
  fence?: OpenFence,
  session?: string,
): CommandFleetDocument | undefined {
  const rows = roster.documents.filter(
    (doc) =>
      doc.act.key === key &&
      (session === undefined || doc.sessionId === session) &&
      (!fence || sameOpenFence(doc.act.fence, fence)),
  );
  return rows.length === 1 ? rows[0] : undefined;
}

/** A native step's act: none for a catalogued read, else the action's one fenced act. */
export const actFor = (ctx: Pick<CommandContext, "act">, key: string) => {
  const operation = nativeDispatchDeclaration(key);
  return operation && isReadEffect(operation.effect) ? null : ctx.act();
};

/** Resolve the target session for one fleet dispatch, then dispatch through `RevitFleet.dispatch`. */
export const nativeStep = <A = unknown>(
  fleet: CommandFleet,
  target: {
    readonly session?: string;
    readonly key?: DocumentKey | null;
    readonly act: DocumentActTarget | null;
  },
  key: string,
  input: unknown,
  requestId?: string,
  via: string | null = null,
): Effect.Effect<A, StepFailure> =>
  Effect.gen(function* () {
    const failStep = (
      message: string,
      status: number,
      outcome: StepFailure["outcome"],
      result?: unknown,
    ) => Effect.fail(new StepFailure(message, status, outcome, result));

    const roster = yield* fleet.roster;
    let sessionId: string | undefined;
    let matched: CommandFleetDocument | undefined;
    if (target.key) {
      const matches = roster.documents.filter(
        (doc) =>
          doc.act.key === target.key &&
          (target.session === undefined || doc.sessionId === target.session),
      );
      if (matches.length === 0)
        return yield* failStep("No open Revit document holds this document key.", 409, "refused");
      if (matches.length > 1)
        return yield* failStep(
          "More than one open Revit document holds this document key.",
          409,
          "refused",
        );
      matched = matches[0]!;
      if (target.act && !sameOpenFence(matched.act.fence, target.act.fence))
        return yield* failStep("The document opening changed before dispatch.", 409, "refused");
      sessionId = matched.sessionId;
    } else if (target.session) {
      const byId = roster.sessions.find((s) => s.sessionId === target.session);
      if (byId) {
        sessionId = byId.sessionId;
      } else {
        const bySdk = roster.sessions.filter((s) => s.sdkSessionId === target.session);
        if (bySdk.length !== 1)
          return yield* failStep(
            bySdk.length > 1
              ? `Session selector '${target.session}' matches more than one Revit session.`
              : `No connected Revit session matches '${target.session}'.`,
            bySdk.length > 1 ? 409 : 503,
            "refused",
          );
        sessionId = bySdk[0]!.sessionId;
      }
    } else if (roster.sessions.length === 1) {
      sessionId = roster.sessions[0]!.sessionId;
    } else {
      return yield* failStep(
        roster.sessions.length === 0
          ? "No connected Revit session."
          : "Multiple Revit sessions are connected; specify a target session or document.",
        roster.sessions.length === 0 ? 503 : 409,
        "refused",
      );
    }

    const dispatchTarget = target.act ?? matched?.act ?? null;
    const id = requestId ?? crypto.randomUUID();
    const intentSha = commandSha256Hex(
      JSON.stringify({
        sessionId,
        key,
        body: input ?? {},
        target: dispatchTarget,
        ...(via !== null ? { via } : {}),
      }),
    );
    const dispatched = yield* fleet.dispatch({
      requestId: id,
      intentSha,
      sessionId,
      key,
      body: input ?? {},
      target: dispatchTarget,
      via,
    });

    switch (dispatched.outcome.kind) {
      case "succeeded":
        return dispatched.outcome.result as A;
      case "failed":
        return yield* failStep(
          dispatched.outcome.message,
          dispatched.outcome.status,
          "failed",
          dispatched.outcome.payload,
        );
      case "refused":
        return yield* failStep(dispatched.outcome.message, 409, "refused");
      case "cancelled":
        return yield* failStep("Operation cancelled.", 499, "cancelled");
      case "unknown":
        return yield* failStep(dispatched.outcome.message, 503, "unknown");
    }
  });

type WorkSpec<S extends z.ZodType = z.ZodType> = RouteStateSpec<S> & {
  editable: readonly WorkPath[];
};
interface WorkSelection<W> {
  cells?: readonly WorkPath[];
  edits?: readonly WorkPath[];
  facts?: readonly (readonly [keyof W & string, ...(string | number)[]])[];
}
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
/** Work writes a command makes, each authored by the command's own admitted `Writer`. */
interface CommandWorkWrites {
  /** A trusted host publication (readback, adoption), compare-and-set on `expectedRevision`. */
  publish(
    key: Parameters<RouteWorkspace["publish"]>[0],
    route: string,
    patches: Parameters<RouteWorkspace["publish"]>[3],
    expectedRevision: number,
  ): ReturnType<RouteWorkspace["publish"]>;
  /** An ordinary undoable edit, a Timeline member like any person's or Pea's. */
  write(
    key: Parameters<RouteWorkspace["write"]>[0],
    route: string,
    input: Parameters<RouteWorkspace["write"]>[3],
  ): ReturnType<RouteWorkspace["write"]>;
  /** Seeds absent Work (revision 0 compare-and-set). */
  start(
    key: Parameters<RouteWorkspace["start"]>[0],
    seed: unknown,
  ): ReturnType<RouteWorkspace["start"]>;
}
export interface CommandContext {
  admission: ActionAdmission;
  caller: Caller;
  act(): DocumentActTarget;
  basis: Basis | null;
  readonly work: CommandWorkReads & CommandWorkWrites;
  consumed: Consumed[];
  selectWork<S extends z.ZodType>(
    spec: WorkSpec<S>,
    handle: WorkHandle,
    select?: (
      doc: z.output<S>,
      cells: readonly { path: WorkPath; cell: CellLike }[],
    ) => WorkSelection<z.output<S>>,
  ): Promise<z.output<S>>;
  read: { receipts(id?: string): ActionReceipt[] };
  readonly clock: { now(): string };
  readonly ids: { mint(): string };
}
export interface CommandBinding {
  refinement?: { basis: Basis | null };
  consumes?: Consumed[];
  claims?: Claim[];
  effects: Footprint;
  preflight?(): Promise<void> | Effect.Effect<void, unknown>;
  prepare?(): Promise<unknown> | Effect.Effect<unknown, unknown>;
}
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

export type RecordedOutcome = {
  readonly kind: "file" | "native";
  readonly key: string;
  readonly input: unknown;
  readonly result: unknown;
};
export type Retirement = {
  readonly work: WorkKey;
  readonly route: string;
  readonly paths: readonly WorkPath[];
};
export type RetirementDeclaration<P = unknown> = (
  prepared: P,
  outcomes: readonly RecordedOutcome[],
  input: Record<string, unknown>,
) => readonly Retirement[];

export interface CommandExecutor {
  readonly sealOnly?: true;
  definition: Command | ((context: CommandContext) => Command | Promise<Command>);
  prepared: z.ZodType;
  sealInput?: z.ZodType;
  seal?(prepared: unknown): { request: unknown; evidence?: unknown };
  bind(context: CommandContext): Promise<CommandBinding>;
  run(context: CommandContext, execution: ActionExecution): Step<unknown>;
  recover?: StepRecovery;
  boundary?: "work";
  retire?: RetirementDeclaration;
  cancel?(requestId: string): Effect.Effect<unknown, unknown>;
}
export type CommandRegistry = (key: string) => CommandExecutor;

type AuthoredInput<C extends Command> = C extends { authoredInput: infer S extends z.ZodType }
  ? z.output<S> & { work: WorkHandle }
  : z.output<C["input"]>;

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
