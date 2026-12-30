import type {
  DocumentKey,
  Emitting,
  ExecutionTarget,
  ReadingName,
  SettingTierRead,
} from "@pe/host-contracts/agent";
import type {
  AdmissionDoorKind,
  FileBody,
  HostBodies,
  HttpRequest,
  ProductDeclaration,
} from "@pe/host-contracts/agent/product";
import { Context, Effect, Layer, Schema } from "effect";
import { HttpRouter, type HttpServerRequest, type HttpServerResponse } from "effect/http";
import type { z } from "zod";

import {
  type Command as CoreCommand,
  type HeavyReadCache,
  type Refused,
  type RevitRead,
  type RhvacRunner,
} from "@pe/host-core";
import type { DocumentDecisions } from "@pe/host-core/decisions";
import type { ReadingPublisher, Readings } from "@pe/host-core/readings";
import type { RegisteredRead } from "@pe/host-core/reads";
import type { CaptureKinds } from "./kept-captures.ts";
import {
  productDecode,
  productIO,
  productRefusal,
  type ProductDocumentMark,
} from "./product-command.ts";

type Undeclared<P extends ProductDeclaration> = {
  readonly emits?: { readonly [K in Exclude<keyof P["readings"], Emitting<P>>]?: never };
};
type Declares<Table, Slot extends string> = [keyof Table] extends [never] ? never : Slot;
type OwedBodies<P extends ProductDeclaration, Bodies> = Undeclared<P> &
  Required<
    Pick<
      Bodies,
      (
        | Declares<P["http"], "http">
        | Declares<P["local"], "local">
        | Declares<P["files"], "files">
        | ([Emitting<P>] extends [never] ? never : "emits")
      ) &
        keyof Bodies
    >
  >;

type JsonFile = Pick<SettingTierRead, "sha256" | "json" | "error">;
export type HostOffer = {
  readonly decisions: DocumentDecisions;
  readonly cited: (document: DocumentKey, sha256: string) => Effect.Effect<string, Refused>;
  readonly captures: { readonly kept: CaptureKinds };
  readonly jsonFiles: {
    readonly firmSettings: (owner: string) => JsonFile;
    readonly at: (path: string) => JsonFile;
  };
};
export type HostOffers = HostOffer & {
  rhvac?: RhvacRunner["Service"];
  readonly documentMark?: ProductDocumentMark;
  cache?: HeavyReadCache["Service"];
  readonly readings?: Readings["Service"];
};
type Dependencies = Pick<HostOffers, "cache" | "rhvac">;

export type ProductHttpRunner = (
  request: Omit<HttpRequest, "input"> & { body: unknown; params?: unknown },
  deps: HostOffers,
) => Effect.Effect<unknown, Refused>;

export interface ProductHostPortValue {
  readonly offer: HostOffers;
  readonly mount: <E = never, R = never>(
    admission: AdmissionDoorKind,
    method: Parameters<HttpRouter.HttpRouter["add"]>[0],
    path: HttpRouter.PathInput,
    handler:
      | HttpServerResponse.HttpServerResponse
      | Effect.Effect<HttpServerResponse.HttpServerResponse, E, R>
      | ((
          request: HttpServerRequest.HttpServerRequest,
        ) => Effect.Effect<HttpServerResponse.HttpServerResponse, E, R>),
  ) => Effect.Effect<
    void,
    never,
    | HttpRouter.HttpRouter
    | HttpRouter.Request.From<"Requires", Exclude<R, HttpRouter.Provided>>
    | HttpRouter.Request.From<"Error", E>
  >;
  readonly mountHttp: (
    route: ProductDeclaration["http"][string],
    run: ProductHttpRunner,
  ) => Effect.Effect<void, never, HttpRouter.HttpRouter>;
}

export class ProductHostPort extends Context.Service<ProductHostPort, ProductHostPortValue>()(
  "pe/ProductHostPort",
) {}

export type ProductRoutesLayer = Layer.Layer<never, never, HttpRouter.HttpRouter | ProductHostPort>;

export function composeProductRoutes(
  hosts: readonly { readonly routes: ProductRoutesLayer }[],
): ProductRoutesLayer {
  return hosts.reduce<ProductRoutesLayer>(
    (acc, host) => Layer.merge(acc, host.routes),
    Layer.empty,
  );
}

export type CommandBody<D = Dependencies> = (deps: D) => CoreCommand<any, any>;
export type LocalRun = Effect.Effect<unknown, unknown, RhvacRunner>;
export type EmitCall = {
  call: {
    readonly target: Extract<ExecutionTarget, { kind: "document" }>;
    readonly request: unknown;
  };
  answer: { readonly value: unknown };
  needs: RevitRead | Effect.Services<ReturnType<RevitRead["Service"]["native"]>>;
};
export type Emitter<D> = {
  readonly kind: string;
  readonly schema: z.ZodType<{ readonly id: string }>;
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
  EmitCall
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
  readonly publishes?: {
    readonly [K in keyof NonNullable<P["publishes"]>]: (deps: D) => ReadingPublisher;
  };
  readonly local?: {
    [K in keyof P["local"]]: P["local"][K] extends { effect: "SessionWrite" }
      ? LocalStep
      : NonNullable<ContractBodies<P, D>["local"]>[K];
  };
  readonly emits?: { [K in keyof EventBodies<P, D>]: BindEmitter<EventBodies<P, D>[K]> };
  readonly routes?: ProductRoutesLayer;
};

type ProductMount<P extends ProductDeclaration, D> = {
  product: P;
  reads: ReadonlyArray<RegisteredRead<any, any>>;
  executors: (...args: Parameters<CommandBody<D>>) => Record<string, CoreCommand<any, any>>;
  routes: ProductRoutesLayer;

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
  publish: (readings: Readings["Service"], deps: D) => void;
  emitters: Record<string, Emitter<D>>;
};
export function implement<P extends ProductDeclaration, D = Dependencies>(
  product: P,
  checked: ProductBodies<P, D> & OwedBodies<P, ProductBodies<P, D>>,
): ProductMount<P, D> {
  const bodies = checked as unknown as ProductBodies<ProductDeclaration, D>;
  const emitting: Readonly<Record<string, Emitter<D>["bind"] | undefined>> = bodies.emits ?? {};
  for (const name of Object.keys(bodies.readings))
    if (!Object.hasOwn(product.readings, name)) throw Error(`Undeclared host reading ${name}`);
  for (const [name, home] of Object.entries(product.homes)) {
    if (home.read !== "product" || home.owner !== product.id) continue;
    const readers = Object.values(product.readings).filter((r) => r.sources.includes(name));
    if (readers.length !== 1)
      throw Error(`Home ${home.key} needs exactly one reading from ${product.id}`);
  }
  const reads = Object.entries(product.readings).map(([name, { handle }]) => {
    const definition = bodies.readings[name];
    if (definition?.key !== handle.key) throw Error(`Wrong host body for ${handle.key}`);
    return definition;
  });
  const local: Readonly<
    Record<string, LocalStep | ((input: unknown, deps: D) => LocalRun) | undefined>
  > = bodies.local ?? {};
  const httpEntries = Object.entries(product.http).map(([key, route]) => {
    const handler = bodies.http?.[key];
    if (!handler) throw Error(`No host body for the HTTP route ${key}`);
    const run: ProductHttpRunner = (request, deps) =>
      productDecode(route.input, {
        params: request.params ?? {},
        query: Object.fromEntries(request.query),
        body: request.body,
      }).pipe(
        Effect.flatMap(({ body }) =>
          productIO("product.http", () =>
            handler({ ...request, input: body }, deps as unknown as D),
          ),
        ),
      );
    return { route, run };
  });
  const declaredHttpLayer: ProductRoutesLayer =
    httpEntries.length === 0
      ? Layer.empty
      : HttpRouter.use((router) =>
          Effect.gen(function* () {
            const host = yield* ProductHostPort;
            for (const { route, run } of httpEntries)
              yield* host
                .mountHttp(route, run)
                .pipe(Effect.provideService(HttpRouter.HttpRouter, router));
          }),
        );
  const routes: ProductRoutesLayer = bodies.routes
    ? Layer.merge(declaredHttpLayer, bodies.routes)
    : declaredHttpLayer;
  return {
    product,
    reads,
    executors: (...args: Parameters<CommandBody<D>>) =>
      Object.fromEntries(
        Object.entries(bodies.commands).map(([key, make]) => [key, make(...args)]),
      ),
    routes,
    local: Object.fromEntries(
      Object.entries(product.local).map(
        ([key, entry]): readonly [string, ProductMount<P, D>["local"][string]] => {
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
    publish(readings, deps) {
      for (const [name, declaration] of Object.entries(product.publishes ?? {})) {
        const body = bodies.publishes?.[name as ReadingName];
        if (!body) throw Error(`No host body for the published reading ${name}`);
        readings.publish(name as ReadingName, declaration!, body(deps));
      }
    },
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
