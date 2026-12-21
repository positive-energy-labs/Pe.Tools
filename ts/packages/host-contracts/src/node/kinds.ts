import type { At, HomeRoot, LogKind, PathAt, StateDirectory, StateRoot } from "../storage-types.ts";
/** A kind binds location, decode and preservation. Only Kind.in mints a StoredFile. */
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

import { mintHomePath, mintStatePath } from "../store-paths.ts";
import { under } from "./store.ts";

type RootAt<A extends At> = {
  home: HomeRoot;
  state: StateRoot | StateDirectory;
}[A];

type KindSpec<T, Args extends readonly unknown[]> = {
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
};
type Kind<T, A extends At, Args extends readonly unknown[]> = KindRule<T, A> & {
  /** The only way to a path. A home kind takes a home bound to this machine; a state kind takes the state root. */
  in(root: RootAt<A>, ...args: Args): StoredFile<T, A>;
};

/** A stored file: its kind and its path, bound together. Minted only by `Kind.in`. */
export type StoredFile<T, A extends At> = {
  readonly kind: KindRule<T, A>;
  readonly path: PathAt<A>;
  readonly place: string;
  readonly machine: StateRoot;
};

const issued = new WeakSet<object>();

export function assertStoredFile(file: StoredFile<unknown, At>, at?: At): void {
  if (!issued.has(file) || (at && file.kind.at !== at))
    throw Error("Stored I/O requires a kind-minted file of the right class.");
}

function kind<T, A extends At, Args extends readonly unknown[]>(
  at: A,
  spec: KindSpec<T, Args>,
  bind: (root: RootAt<A>, segments: readonly string[]) => { path: PathAt<A>; machine: StateRoot },
  empty?: () => T,
  onInvalid?: "discard" | "keep" | "fence",
): Kind<T, A, Args> {
  const made: Kind<T, A, Args> = {
    at,
    schema: spec.schema,
    parse: spec.parse,
    parseBytes: spec.parseBytes,
    empty,
    onInvalid,
    in(root, ...args) {
      const file = Object.freeze({
        kind: made,
        ...bind(root, spec.segments(...args)),
        place: spec.place(...args),
      });
      issued.add(file);
      return file;
    },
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
  spec: KindSpec<T, Args> &
    (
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
