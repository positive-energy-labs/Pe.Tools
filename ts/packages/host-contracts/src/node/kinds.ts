import type { At, HomeRoot, LogKind, PathAt, StateDirectory, StateRoot } from "../storage-types.ts";
import type { z } from "zod";
export {
  appendStateLine,
  createStateCache,
  read,
  readState,
  readStateAsync,
  sha256Hex,
  StateRejected,
  StateUnavailable,
  stateValue,
  storedFiles,
  updateState,
} from "./store.ts";

const mintToken = Symbol("kind-mint");

import { mintHomePath, mintStatePath } from "../store-paths.ts";
import { under } from "./store.ts";

type RootAt<A extends At> = {
  home: HomeRoot;
  state: StateRoot | StateDirectory;
}[A];

type KindSpec<T, Args extends readonly unknown[]> = {
  readonly place: (...args: Args) => string;
  readonly schema: z.ZodType<T>;
  readonly segments: (...args: Args) => readonly string[];
  readonly parse?: (text: string) => unknown;
  readonly parseBytes?: (bytes: Buffer) => unknown;
};

type KindRule<T, A extends At> = {
  readonly at: A;
  readonly schema: z.ZodType<T>;
  readonly parse?: (text: string) => unknown;
  readonly parseBytes?: (bytes: Buffer) => unknown;
  readonly empty?: () => T;
  readonly onInvalid?: "discard" | "keep" | "fence";
  readonly maxBytes?: number;
};
type Kind<T, A extends At, Args extends readonly unknown[]> = KindRule<T, A> & {
  in(root: RootAt<A>, ...args: Args): StoredFile<T, A>;
};

let mintStored: <T, A extends At>(
  kind: KindRule<T, A>,
  binding: { path: PathAt<A>; machine: StateRoot },
  place: string,
) => StoredFile<T, A>;
export class StoredFile<T, A extends At> {
  readonly #brand = true;
  readonly kind: KindRule<T, A>;
  readonly path: PathAt<A>;
  readonly place: string;
  readonly machine: StateRoot;
  private constructor(
    token: typeof mintToken,
    kind: KindRule<T, A>,
    path: PathAt<A>,
    place: string,
    machine: StateRoot,
  ) {
    if (token !== mintToken) throw Error("Stored I/O requires a kind-minted file.");
    this.kind = kind;
    this.path = path;
    this.place = place;
    this.machine = machine;
    Object.freeze(this);
  }
  static {
    mintStored = (kind, binding, place) =>
      new StoredFile(mintToken, kind, binding.path, place, binding.machine);
  }
  static assert(file: unknown, at?: readonly At[]): void {
    if (
      typeof file !== "object" ||
      file === null ||
      !(#brand in file) ||
      (at && !at.includes(file.kind.at))
    )
      throw Error("Stored I/O requires a kind-minted file of the right class.");
  }
  isState(): this is StoredFile<T, "state"> {
    return this.kind.at === "state";
  }
}
Object.freeze(StoredFile);

function kind<T, A extends At, Args extends readonly unknown[]>(
  at: A,
  spec: KindSpec<T, Args>,
  bind: (root: RootAt<A>, segments: readonly string[]) => { path: PathAt<A>; machine: StateRoot },
  empty?: () => T,
  onInvalid?: "discard" | "keep" | "fence",
  maxBytes?: number,
): Kind<T, A, Args> {
  const made: Kind<T, A, Args> = {
    at,
    schema: spec.schema,
    parse: spec.parse,
    parseBytes: spec.parseBytes,
    empty,
    onInvalid,
    maxBytes,
    in: (root, ...args) =>
      mintStored(made, bind(root, spec.segments(...args)), spec.place(...args)),
  };
  return Object.freeze(made);
}
export const homeKind = <T, Args extends readonly unknown[] = []>(spec: KindSpec<T, Args>) =>
  kind("home", spec, (root, segments) => ({
    path: mintHomePath(under(root.root, segments)),
    machine: root.machine,
  }));
export const stateKind = <T, Args extends readonly unknown[] = []>(
  spec: KindSpec<T, Args> & {
    maxBytes?: number;
  } & (
      | { empty?: () => NoInfer<T>; onInvalid?: "discard" | "keep" }
      | { empty?: never; onInvalid: "fence" }
    ),
) =>
  kind(
    "state",
    spec,
    (root, segments) => ({
      path: mintStatePath(under("path" in root ? root.path : root.state, segments)),
      machine: "machine" in root ? root.machine : root,
    }),
    spec.empty,
    spec.onInvalid,
    spec.maxBytes,
  );

export const stateLog = <T, Args extends readonly unknown[] = []>(
  spec: Pick<KindSpec<T, Args>, "place" | "schema" | "segments">,
): LogKind<T, Args> => ({
  in: (root, ...args) => ({
    schema: spec.schema,
    path: mintStatePath(under("path" in root ? root.path : root.state, spec.segments(...args))),
    place: spec.place(...args),
    machine: "machine" in root ? root.machine : root,
  }),
});
