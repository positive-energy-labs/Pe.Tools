import type { At, HomeRoot, LogKind, PathAt, StateDirectory, StateRoot } from "../storage-types.ts";
/** A kind binds location, decode and preservation. Only Kind.in mints a StoredFile. */
import { join } from "node:path";
import type { z } from "zod";
export {
  appendStateLine,
  createStateCache,
  read,
  readState,
  readStateAsync,
  serializeStateSync,
  sha256Hex,
  StateOverLimit,
  StateRejected,
  StateUnavailable,
  stateValue,
  updateState,
  type StateRead,
} from "./store.ts";

const mintToken = Symbol("kind-mint");

import { mintHomePath, mintStatePath } from "../store-paths.ts";

type RootAt<A extends At> = {
  home: HomeRoot;
  state: StateRoot | StateDirectory;
}[A];

export type KindSpec<T, Args extends readonly unknown[]> = {
  /** The location in words a person knows. */
  readonly place: (...args: Args) => string;
  readonly schema: z.ZodType<T>;
  /** Path segments under the root. Each is one name: no separator, no `.` or `..`. */
  readonly segments: (...args: Args) => readonly string[];
  /** Replaces `JSON.parse` for a file that is not one JSON value. */
  readonly parse?: (text: string) => unknown;
  readonly parseBytes?: (bytes: Buffer) => unknown;
};

/** What a kind says about every file of it, whatever its arguments. */
type KindRule<T, A extends At> = {
  readonly at: A;
  readonly schema: z.ZodType<T>;
  readonly parse?: (text: string) => unknown;
  readonly parseBytes?: (bytes: Buffer) => unknown;
  readonly empty?: () => T;
  readonly onInvalid?: "discard" | "keep" | "fence";
  /** The most bytes a file of this kind holds: a larger one reads as unavailable through one
   *  bounded handle, and a write that would cross it is refused (`StateOverLimit`). */
  readonly maxBytes?: number;
};
export type Kind<T, A extends At, Args extends readonly unknown[]> = KindRule<T, A> & {
  /** The only way to a path. A home kind takes a home bound to this machine; a state kind takes the state root. */
  in(root: RootAt<A>, ...args: Args): StoredFile<T, A>;
};

/** A stored file: its kind and its path, bound together. Minted only by `Kind.in`. */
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

export const under = (root: string, segments: readonly string[]): string => {
  for (const segment of segments)
    if (!segment || segment === "." || segment === ".." || /[\\/]/.test(segment))
      throw Error(`'${segment}' is not one path segment, so no stored path is made from it.`);
  return join(root, ...segments);
};

export function kind<T, A extends At, Args extends readonly unknown[]>(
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
/** Authored bytes, never removed by a reader. */
export const homeKind = <T, Args extends readonly unknown[] = []>(spec: KindSpec<T, Args>) =>
  kind("home", spec, (root, segments) => ({
    path: mintHomePath(under(root.root, segments)),
    machine: root.machine,
  }));
/** Machine state. An optional file is empty when absent. Updates to an absent or rejected file begin with its empty value. */
export const stateKind = <T, Args extends readonly unknown[] = []>(
  spec: KindSpec<T, Args> & {
    empty?: () => NoInfer<T>;
    onInvalid?: "discard" | "keep";
    maxBytes?: number;
  },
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
