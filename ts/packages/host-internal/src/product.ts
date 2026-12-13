import { Effect } from "effect";
import type { z } from "zod";
import {
  documentKeySchema,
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
import { declareHome, type HomeFiles, type HomeReader } from "./home-files.ts";
import type { CaptureKinds } from "./kept-captures.ts";
import type { RunPods } from "./pod-runner.ts";
import type { RevitRead } from "@pe/host-core";
import { feedDep } from "@pe/host-contracts/agent/feed";
import {
  LEAF_PREFIXES,
  body,
  leaf,
  type LeafDep,
  type Read,
  type ReadContext,
} from "./reads/door.ts";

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
/** A declared host file as a read input: its name and schemas come from the declaration. */
export const hostFile = <F extends ProductDeclaration["files"], K extends keyof F & string>(
  product: { readonly files: F },
  key: K,
  validate = true,
): {
  readonly name: string;
  readonly input: F[K]["input"];
  readonly output: F[K]["output"];
  readonly leaf: true;
  readonly dep: LeafDep<z.output<F[K]["input"]>>;
  readonly validate: boolean;
} => {
  const file: F[K] = product.files[key];
  // Typed here and not by `leaf`'s inference, so each schema keeps its declared type and a read
  // infers from it.
  return leaf(
    `${LEAF_PREFIXES.file}${key}`,
    file.input,
    file.output,
    hostFileDep,
    validate,
  ) as ReturnType<typeof hostFile<F, K>>;
};
/**
 * A host file's body reads the host's kept captures and the document its args name: it moves with
 * the kept-capture store (whose writes and retirements publish `captures/kept`) and that document.
 */
const hostFileDep = (args: unknown) => {
  const target = documentKeySchema.safeParse(
    typeof args === "object" && args !== null && "target" in args ? args.target : undefined,
  );
  return [feedDep.capture("kept"), ...(target.success ? [feedDep.document(target.data)] : [])];
};
const homeDeps = new Map<string, () => ReturnType<typeof feedDep.home>>();
/** One dep per home key, so every leaf of one home declares the same dep. */
const homeDep = (key: string) => {
  const dep = homeDeps.get(key) ?? (() => feedDep.home(key));
  homeDeps.set(key, dep);
  return dep;
};
type ProductHome<P extends Pick<ProductDeclaration, "homes">> = {
  [K in keyof P["homes"]]: P["homes"][K] extends { read: "product" } ? K : never;
}[keyof P["homes"]] &
  string;
/**
 * A home the product reads itself, as a read input: every tier's files for the target's project
 * home. `from` is the same input for a command, which holds the files service and the pointer.
 */
export const homeLeaf = <P extends Pick<ProductDeclaration, "homes">, T>(
  product: P,
  name: ProductHome<P>,
  reader: HomeReader<T>,
) => {
  // The reader is held by the home's key, so a product that renames a used home still finds it.
  const { key } = product.homes[name];
  return {
    // `home:` names a home's input apart from a declared host file of the same key.
    ...leaf(
      `${LEAF_PREFIXES.home}${key}`,
      documentKeySchema.nullable(),
      reader.schema,
      homeDep(key),
    ),
    from: (files: HomeFiles["Service"], pointer?: string | null) =>
      Effect.map(files.home(key, pointer), (value) => reader.schema.parse(value)),
  };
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

/**
 * The host half of a product: one body per declared reading, command, `http` route and local
 * operation, and one reader per home only the product can read, or `tsc` fails. Its retained
 * readings are the kernel's from here.
 */
export function implement<P extends ProductDeclaration, D = Dependencies>(
  product: P,
  bodies: HostBodies<P, ReadContext, CommandBody<D>, D, LocalRun, EmitCall, HomeReader> &
    OwedBodies<P, HostBodies<P, ReadContext, CommandBody<D>, D, LocalRun, EmitCall, HomeReader>>,
): {
  product: P;
  reads: Record<string, Read<unknown, unknown>>;
  executors: (...args: Parameters<CommandBody<D>>) => Record<string, CommandExecutor>;
  /** Outside a command the host hands these bodies the same offer, so each takes `D`. */
  http: Record<string, (request: HttpRequest, deps: D) => Promise<unknown>>;
  local: Record<string, (input: unknown, deps: D) => LocalRun>;
  files: Record<string, FileBody<D>>;
  register: () => void;
  /** By the call key each emitting reading declares with a `snapshot` policy. */
  emitters: Record<string, Emitter<D>>;
};
export function implement<D>(
  product: ProductDeclaration,
  bodies: HostBodies<
    ProductDeclaration,
    ReadContext,
    CommandBody<D>,
    D,
    LocalRun,
    EmitCall,
    HomeReader
  >,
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
  const reads = Object.fromEntries(
    Object.entries(product.readings).map(([key, { handle }]) => {
      const run = bodies.readings[key];
      if (!run) throw Error(`No host body for ${handle.key}`);
      if (typeof run === "function") return [key, body(handle, run)];
      if (run.contract && (run.contract !== handle || run.name !== handle.key))
        throw Error(`Wrong host body for ${handle.key}`);
      return [key, run.contract ? run : body(handle, run.run)];
    }),
  );
  return {
    product,
    reads,
    /** The host registers these from its product list; importing a product registers nothing. */
    register() {
      for (const [key, reader] of homes) declareHome(key, reader);
    },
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
