import { Effect, Schema } from "effect";
import type { z } from "zod";
import type { ExecutionTarget } from "@pe/host-contracts/agent";
import type {
  FileBody,
  HostBodies,
  HttpRequest,
  OwedBodies,
  ProductDeclaration,
} from "@pe/host-contracts/agent/product";
import type { CommandCache } from "./command-primitives.ts";
import type { DeclaredHomeReader, HomeFiles, HomeReader } from "./home-files.ts";
import type { CaptureKinds } from "./kept-captures.ts";
import {
  type Refused,
  type RhvacRunner,
  type RevitRead,
  type Command as CoreCommand,
} from "@pe/host-core";
import {
  productDecode,
  productIO,
  productRefusal,
  type ProductDocumentMark,
} from "./product-command.ts";
import type { RegisteredRead } from "@pe/host-core/reads";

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
  readonly files: HomeFiles["Service"];
};
/**
 * What a host offers every product body: the offer, and what only a command holds. The host states
 * it once here; a product's dependency type takes the members it needs, so no host line depends on
 * which products are registered.
 */
export type HostOffers = HostOffer & {
  rhvac?: RhvacRunner["Service"];
  documentMark?: ProductDocumentMark;
  /** `@pe/host-core`'s `HeavyReadCache` for invalidating/storing product heavy reads (P-025). */
  cache?: CommandCache;
};
type Dependencies = Pick<HostOffers, "cache">;

/** A product constructs its commands from the services provided by this Host. */
export type CommandBody<D = Dependencies> = (deps: D) => CoreCommand<any, any>;
/** What a local operation's body answers with: the host's own services, and any failure. */
export type LocalRun = Effect.Effect<unknown, unknown, RhvacRunner>;
/**
 * What the kernel hands and takes from an `emits` body: the `snapshot` call it answers through
 * `/call`, and the answer beside the value the kernel keeps.
 */
export type EmitCall = {
  call: {
    readonly target: Extract<ExecutionTarget, { kind: "document" }>;
    readonly request: unknown;
  };
  answer: { readonly value: unknown };
  needs: RevitRead | Effect.Services<ReturnType<RevitRead["Service"]["native"]>>;
};
/** One emitting call as the call route runs it: the declared kind, its schema and the body. */
export type Emitter<D> = {
  readonly kind: string;
  readonly schema: z.ZodType<{ readonly id: string }>;
  /** Validate the request before the capture store begins acquisition. */
  readonly bind: (
    call: EmitCall["call"],
    deps: D,
  ) => Effect.Effect<
    Effect.Effect<EmitCall["answer"] & { readonly capture: object }, unknown, EmitCall["needs"]>,
    Refused
  >;
};

type ContractBodies<P extends ProductDeclaration, D> = HostBodies<
  P,
  RegisteredRead<any, any>,
  CommandBody<D>,
  D,
  LocalRun,
  EmitCall,
  HomeReader
>;
type EventBodies<P extends ProductDeclaration, D> = NonNullable<ContractBodies<P, D>["emits"]>;
type BindEmitter<F> = F extends (...args: infer A) => infer R
  ? (...args: A) => Effect.Effect<R, Refused>
  : never;
type LocalStep = { readonly stepKind: string };
type ProductBodies<P extends ProductDeclaration, D> = Omit<
  ContractBodies<P, D>,
  "local" | "emits"
> & {
  readonly commands: { [K in keyof P["commands"]]: CommandBody<D> };
  readonly local?: {
    [K in keyof P["local"]]: P["local"][K] extends { effect: "SessionWrite" }
      ? LocalStep
      : NonNullable<ContractBodies<P, D>["local"]>[K];
  };
  readonly emits?: { [K in keyof EventBodies<P, D>]: BindEmitter<EventBodies<P, D>[K]> };
};

/**
 * The host half of a product: one body per declared reading, command, `http` route and local
 * operation, and one reader per home only the product can read, or `tsc` fails. Its retained
 * readings are the kernel's from here.
 */
type ProductMount<P extends ProductDeclaration, D> = {
  product: P;
  reads: ReadonlyArray<RegisteredRead<any, any>>;
  executors: (...args: Parameters<CommandBody<D>>) => Record<string, CoreCommand<any, any>>;
  /** Outside a command the host hands these bodies the same offer, so each takes `D`. */
  http: ReadonlyArray<{
    readonly route: ProductDeclaration["http"][string];
    readonly run: (
      request: Omit<HttpRequest, "input"> & { body: unknown; params?: unknown },
      deps: D,
    ) => Effect.Effect<unknown, Refused>;
  }>;

  local: Record<
    string,
    | { readonly effect: "Read"; readonly run: (input: unknown, deps: D) => LocalRun }
    | {
        readonly effect: "SessionWrite";
        readonly stepKind: string;
        readonly prepare: (
          input: unknown,
        ) => Effect.Effect<{ input: unknown; paths: readonly string[] }, Refused>;
      }
  >;
  files: Record<string, FileBody<D>>;
  /** Immutable product-owned home reader declarations, wired per Host Layer instance. */
  readonly homeReaders: Readonly<Record<string, DeclaredHomeReader>>;
  /** By the call key each emitting reading declares with a `snapshot` policy. */
  emitters: Record<string, Emitter<D>>;
};
export function implement<P extends ProductDeclaration, D = Dependencies>(
  product: P,
  checked: ProductBodies<P, D> & OwedBodies<P, ProductBodies<P, D>>,
): ProductMount<P, D> {
  const bodies = checked as unknown as ProductBodies<ProductDeclaration, D>;
  // With its names erased a declaration emits nothing, so the table is read by reading name.
  const emitting: Readonly<Record<string, Emitter<D>["bind"] | undefined>> = bodies.emits ?? {};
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
  const local: Readonly<
    Record<string, LocalStep | ((input: unknown, deps: D) => LocalRun) | undefined>
  > = bodies.local ?? {};
  return {
    product,
    reads,
    homeReaders: Object.freeze(homeReaders),
    executors: (...args: Parameters<CommandBody<D>>) =>
      Object.fromEntries(
        Object.entries(bodies.commands).map(([key, make]) => [key, make(...args)]),
      ),
    // A product that declares none passes none: `HostBodies` asks for a table only when a key exists.
    http: Object.entries(product.http).map(([key, route]) => {
      const handler = bodies.http?.[key];
      if (!handler) throw Error(`No host body for the HTTP route ${key}`);
      return {
        route,
        run: (request: Omit<HttpRequest, "input"> & { body: unknown; params?: unknown }, deps: D) =>
          productDecode(route.input, {
            params: request.params ?? {},
            query: Object.fromEntries(request.query),
            body: request.body,
          }).pipe(
            Effect.flatMap(({ body }) =>
              productIO("product.http", () => handler({ ...request, input: body }, deps)),
            ),
          ),
      };
    }),
    local: Object.fromEntries(
      Object.entries(product.local).map(
        ([key, entry]): readonly [string, ProductMount<P, D>["local"][string]] => {
          // Generated local contracts use synchronous, service-free codecs.
          const schema = entry.request as Schema.Codec<unknown, unknown, never, never> | undefined;
          const decode = (raw: unknown) =>
            schema
              ? Schema.decodeUnknownEffect(schema, { onExcessProperty: "error" })(raw ?? {}).pipe(
                  Effect.mapError((error) => productRefusal(error.message, "input.invalid", 422)),
                )
              : Effect.succeed(raw ?? {});
          const body = local[key];
          if (entry.effect === "SessionWrite") {
            if (!body || typeof body === "function" || !body.stepKind)
              throw Error(`No step kind for local operation ${key}`);
            const prepare = (raw: unknown) =>
              decode(raw).pipe(
                Effect.map((input) => ({ input, paths: entry.effects?.(input) ?? [] })),
              );
            return [key, { effect: entry.effect, stepKind: body.stepKind, prepare }];
          }
          if (typeof body !== "function")
            throw Error(`No host body for the local operation ${key}`);
          return [
            key,
            {
              effect: "Read",
              run: (raw, deps) => Effect.flatMap(decode(raw), (input) => body(input, deps)),
            },
          ];
        },
      ),
    ),
    files: { ...bodies.files },
    emitters: Object.fromEntries(
      Object.entries(product.readings).flatMap(([name, { emits, load }]) => {
        if (emits === undefined) return [];
        const bind = emitting[name];
        const schema = product.captures[emits];
        if (!bind || !schema) throw Error(`No host body or capture kind for the reading ${name}`);
        return Object.entries(load?.calls ?? {})
          .filter(([, policy]) => policy?.snapshot)
          .map(([key]) => [key, { kind: emits, schema, bind }]);
      }),
    ),
  };
}
