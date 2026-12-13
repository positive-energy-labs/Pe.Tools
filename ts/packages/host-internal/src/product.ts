import { Effect } from "effect";
import type { z } from "zod";
import {
  type DocumentActTarget,
  type DocumentKey,
  type NativeProcess,
} from "@pe/host-contracts/agent";
import type { HostSessionScope } from "@pe/host-contracts/operation-types";
import type {
  FileBody,
  HostBodies,
  HttpRequest,
  OwedBodies,
  ProductDeclaration,
} from "@pe/host-contracts/agent/product";
import type { AttemptHost } from "./action-execution.ts";
import type { CommandCache, CommandExecutor, CommandFleet } from "./command-primitives.ts";
import type { DeclaredHomeReader, HomeFiles, HomeReader } from "./home-files.ts";
import type { CaptureKinds } from "./kept-captures.ts";
import type { RunPods } from "./pod-runner.ts";
import type { RevitRead } from "@pe/host-core";
import type { RegisteredRead } from "@pe/host-core/reads";

export { sha256Hex as commandSha256Hex } from "@pe/host-core/sha256";
export type { Sha256 as CommandSha256 } from "@pe/host-core/ports";

export {
  actFor,
  bindingStep,
  command,
  CommandRejected,
  fleetRosterRow,
  io,
  nativeStep,
  refused,
  StepFailure,
  type CommandAttemptOutcome,
  type CommandBinding,
  type CommandCache,
  type CommandContext,
  type CommandDispatched,
  type CommandExecutor,
  type CommandFleet,
  type CommandFleetDocument,
  type CommandFleetRoster,
  type CommandFleetSessionRef,
  type CommandRegistry,
  type CommandWorkReads,
  type RecordedOutcome,
  type Retirement,
  type RetirementDeclaration,
  type StepRecovery,
} from "./command-primitives.ts";

/** What a host always holds, so every product body takes it whole, on every path. */
export type HostOffer = {
  /** The kernel capture store: a product reads its declared kinds through `captured`. */
  readonly captures: { readonly kept: CaptureKinds };
  /** Where this host keeps its checkout and its state. */
  readonly roots: { readonly sourceRoot: string | null; readonly rootPath: string };
  readonly files: HomeFiles["Service"];
};
/**
 * What a host offers every product body: the offer, and what only a command holds. The host states
 * it once here; a product's dependency type takes the members it needs, so no host line depends on
 * which products are registered.
 */
export type HostOffers = HostOffer & {
  nativeRead?: RevitRead["Service"];
  projectLifetime?: (target: DocumentKey | DocumentActTarget) => Promise<NativeProcess>;
  runPods?: RunPods;
  /** `@pe/host-core`'s `HeavyReadCache` for invalidating/storing product heavy reads (P-025). */
  cache?: CommandCache;
};
type Dependencies = Pick<HostOffers, "nativeRead" | "projectLifetime" | "cache">;

/** A command's host body. The command registry calls it once with the `@pe/host-core` Fleet and services it owns. */
export type CommandBody<D = Dependencies> = (fleet: CommandFleet, deps: D) => CommandExecutor;
/** What a local operation's body answers with: the host's own services, and any failure. */
export type LocalRun = Effect.Effect<unknown, unknown, AttemptHost>;
/**
 * What the kernel hands and takes from an `emits` body: the `snapshot` call it answers through
 * `/call`, and the answer beside the value the kernel keeps. `selected` reads the open document.
 */
export type EmitCall = {
  call: {
    readonly target: DocumentKey;
    readonly key: string;
    readonly request: unknown;
    readonly scope: HostSessionScope;
    readonly selected: Effect.Effect<
      { readonly address?: string | null; readonly title: string } | undefined,
      unknown
    >;
  };
  answer: {
    readonly value: unknown;
    readonly nativeRequestId?: string;
    /** The exact lifetime the native reply confirmed. */
    readonly ranOn: DocumentActTarget;
    readonly document: string | null;
  };
  needs: RevitRead | Effect.Services<ReturnType<RevitRead["Service"]["native"]>>;
};
/** One emitting call as the call route runs it: the declared kind, its schema and the body. */
export type Emitter<D> = {
  readonly kind: string;
  readonly schema: z.ZodType<{ readonly id: string }>;
  readonly run: (
    call: EmitCall["call"],
    deps: D,
  ) => Effect.Effect<EmitCall["answer"] & { readonly capture: object }, unknown, EmitCall["needs"]>;
};

type ProductBodies<P extends ProductDeclaration, D> = HostBodies<
  P,
  RegisteredRead<any, any>,
  CommandBody<D>,
  D,
  LocalRun,
  EmitCall,
  HomeReader
>;

/**
 * The host half of a product: one body per declared reading, command, `http` route and local
 * operation, and one reader per home only the product can read, or `tsc` fails. Its retained
 * readings are the kernel's from here.
 */
export function implement<P extends ProductDeclaration, D = Dependencies>(
  product: P,
  bodies: ProductBodies<P, D> & OwedBodies<P, ProductBodies<P, D>>,
): {
  product: P;
  reads: ReadonlyArray<RegisteredRead<any, any>>;
  executors: (...args: Parameters<CommandBody<D>>) => Record<string, CommandExecutor>;
  /** Outside a command the host hands these bodies the same offer, so each takes `D`. */
  http: Record<string, (request: HttpRequest, deps: D) => Promise<unknown>>;
  local: Record<string, (input: unknown, deps: D) => LocalRun>;
  files: Record<string, FileBody<D>>;
  /** Immutable product-owned home reader declarations, wired per Host Layer instance. */
  readonly homeReaders: Readonly<Record<string, DeclaredHomeReader>>;
  /** By the call key each emitting reading declares with a `snapshot` policy. */
  emitters: Record<string, Emitter<D>>;
};
export function implement<D>(
  product: ProductDeclaration,
  bodies: ProductBodies<ProductDeclaration, D>,
) {
  // With its names erased a declaration emits nothing, so the table is read by reading name.
  const emitting: Readonly<Record<string, Emitter<D>["run"] | undefined>> = bodies.emits ?? {};
  const readers: Readonly<Record<string, HomeReader | undefined>> = bodies.homes ?? {};
  const homes = Object.entries(product.homes).flatMap(([key, home]) => {
    if (home.read !== "product" || home.owner !== product.id) return [];
    const reader = readers[key];
    if (!reader) throw Error(`No host reader for home ${key}`);
    const place = home.place(key);
    return [
      [home.key, { ...reader, directory: place.at === "setting" ? place.owner : key }] as const,
    ];
  });
  const reads = Object.entries(product.readings).map(([name, { handle }]) => {
    const definition = bodies.readings[name];
    if (definition?.key !== handle.key) throw Error(`Wrong host body for ${handle.key}`);
    return definition;
  });
  const homeReaders: Record<string, DeclaredHomeReader> = Object.create(null);
  for (const [key, reader] of homes) {
    if (Object.hasOwn(homeReaders, key)) throw Error(`Home '${key}' already has a reader`);
    homeReaders[key] = Object.freeze(reader);
  }
  return {
    product,
    reads,
    homeReaders: Object.freeze(homeReaders),
    executors: (...args: Parameters<CommandBody<D>>) =>
      Object.fromEntries(
        Object.entries(bodies.commands).map(([key, make]) => [key, make(...args)]),
      ),
    // A product that declares none passes none: `HostBodies` asks for a table only when a key exists.
    http: { ...bodies.http },
    local: { ...bodies.local },
    files: { ...bodies.files },
    emitters: Object.fromEntries(
      Object.entries(product.readings).flatMap(([name, { emits, load }]) => {
        if (emits === undefined) return [];
        const run = emitting[name];
        const schema = product.captures[emits];
        if (!run || !schema) throw Error(`No host body or capture kind for the reading ${name}`);
        return Object.entries(load?.calls ?? {})
          .filter(([, policy]) => policy?.snapshot)
          .map(([key]) => [key, { kind: emits, schema, run }]);
      }),
    ),
  };
}
