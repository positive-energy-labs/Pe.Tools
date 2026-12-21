import type { Effect, Schema } from "effect";
import type { z } from "zod";
import type { BridgeSessionsListData, HostLocalCatalogEntry } from "../operation-types.ts";
import type { DocumentKey } from "./document-key.ts";
import type { ProductDeclaration } from "./product.ts";
import type { SHEET_COMMANDS } from "./slots/sheet.ts";
import type { Address } from "./target.ts";

type CatalogRow = HostLocalCatalogEntry<string>;
export type LocalOperation = {
  readonly request?: Schema.Top;
  readonly response: Schema.Top;
  readonly says: string;
  readonly effect?: "SessionWrite";
  effects?(input: unknown): readonly string[];
} & Pick<CatalogRow, "displayName" | "requestTypeName" | "responseTypeName" | "searchTerms"> &
  Partial<Pick<CatalogRow, "costTier">>;
export type LocalFootprint<O> = O extends { readonly effect: "SessionWrite" }
  ? { readonly effects: (input: LocalInput<O>) => readonly string[] }
  : { readonly effects?: never };
export type LocalOperations = Readonly<Record<string, LocalOperation>>;

type Snapshots<R> = R extends { load: { calls: infer Calls } }
  ? Extract<Calls[keyof Calls], { snapshot: true }>
  : never;
export type Emits<R, Kind> = [Snapshots<R>] extends [never]
  ? { readonly emits?: never }
  : { readonly emits: Kind };
export type HostFiles = Readonly<
  Record<
    string,
    { readonly input: z.ZodType; readonly output: z.ZodType; readonly emits?: PropertyKey }
  >
>;
export const platformFiles = ["firm", "settings", "capture"] as const;
export type DeclaredFiles<Files extends HostFiles, Kind> = Files & {
  readonly [K in keyof Files & (typeof platformFiles)[number]]: never;
} & {
  readonly [K in keyof Files]: Files[K] extends { readonly emits: PropertyKey }
    ? { readonly emits: Kind; readonly input: z.ZodType<{ target: DocumentKey }> }
    : unknown;
};

type Handle<
  P extends ProductDeclaration,
  K extends keyof P["readings"],
> = P["readings"][K]["handle"];
type ReadingBody<P extends ProductDeclaration, K extends keyof P["readings"]> = {
  readonly key: Handle<P, K>["key"];
  readonly input: z.ZodType<z.output<Handle<P, K>["input"]>>;
  readonly output: z.ZodType<z.output<Handle<P, K>["data"]>>;
};
export type HttpRequest<I = unknown> = {
  readonly input: I;
  readonly query: URLSearchParams;
  readonly session?: string;
  readonly documentKey?: DocumentKey;
};
type LocalInput<O> = O extends { readonly request: infer S extends Schema.Top }
  ? Schema.Schema.Type<S>
  : unknown;
export type HostBodies<
  P extends ProductDeclaration,
  Definition,
  Executor,
  Deps = never,
  Run = never,
  Emit extends { call: unknown; answer: unknown; needs: unknown } = never,
  Reader = never,
> = {
  readonly homes?: ProductRead<P, Reader>;
  readonly readings: {
    readonly [K in keyof P["readings"]]: Definition & ReadingBody<P, K>;
  };
  readonly commands: {
    readonly [K in keyof P["commands"] as P["commands"][K] extends {
      readonly writeBoundary: { readonly phase: "preview"; readonly synthesized: true };
    }
      ? never
      : K]: Executor;
  } & (NonNullable<P["sheetWrites"]>["writes"] extends undefined
    ? unknown
    : Readonly<Record<(typeof SHEET_COMMANDS)[keyof typeof SHEET_COMMANDS], Executor>>);
  readonly files?: {
    readonly [K in keyof P["files"]]: FileBody<
      Deps,
      P["files"][K] extends { readonly emits: infer Kind extends PropertyKey }
        ? Omit<z.output<P["captures"][Kind & keyof P["captures"]]>, "id">
        : unknown
    >;
  };
  readonly emits?: {
    readonly [K in Emitting<P>]: (
      call: Emit["call"],
      deps: Deps,
    ) => Effect.Effect<Emit["answer"] & { readonly capture: Kept<P, K> }, unknown, Emit["needs"]>;
  };
  readonly http?: {
    readonly [K in keyof P["http"]]: (
      request: HttpRequest<z.output<P["http"][K]["input"]>["body"]>,
      deps: Deps,
    ) => Promise<z.output<P["http"][K]["output"]>>;
  };
  readonly local?: {
    readonly [K in keyof P["local"]]: (input: LocalInput<P["local"][K]>, deps: Deps) => Run;
  };
};
export type Emitting<P extends ProductDeclaration> = {
  [K in keyof P["readings"]]: P["readings"][K] extends { readonly emits: PropertyKey } ? K : never;
}[keyof P["readings"]];
type Kept<P extends ProductDeclaration, K extends keyof P["readings"]> = Omit<
  z.output<P["captures"][P["readings"][K]["emits"] & keyof P["captures"]]>,
  "id"
>;
export type OwnRead<P extends ProductDeclaration> = {
  [K in keyof P["homes"]]: P["homes"][K] extends { read: "product"; owner: P["id"] } ? K : never;
}[keyof P["homes"]];
type ProductRead<P extends ProductDeclaration, Reader> = string extends keyof P["homes"]
  ? Readonly<Record<string, Reader>>
  : { readonly [K in OwnRead<P>]: Reader } & {
      readonly [K in Exclude<keyof P["homes"], OwnRead<P>>]?: never;
    };
export type FileBody<Deps, Answer = unknown> = (
  args: unknown,
  host: {
    readonly deps: Deps;
    readonly document: (target: DocumentKey) => Promise<{ readonly address: Address | null }>;
    readonly sessions: () => Promise<BridgeSessionsListData>;
  },
) => Promise<Answer>;
