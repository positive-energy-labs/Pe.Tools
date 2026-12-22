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
};
type Kind<T, A extends At, Args extends readonly unknown[]> = KindRule<T, A> & {
  in(root: RootAt<A>, ...args: Args): StoredFile<T, A>;
};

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
export const homeKind = <T, Args extends readonly unknown[] = []>(spec: KindSpec<T, Args>) =>
  kind("home", spec, (root, segments) => ({
    path: mintHomePath(under(root.root, segments)),
    machine: root.machine,
  }));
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
