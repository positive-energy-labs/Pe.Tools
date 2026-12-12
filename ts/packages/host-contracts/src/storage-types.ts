import type { z } from "zod";
import type { Home } from "./homes.ts";
import type { HomePath, StatePath } from "./store-paths.ts";
export type { HomePath, StatePath } from "./store-paths.ts";

export type At = "home" | "state";
export type PathAt<A extends At> = { home: HomePath; state: StatePath }[A];

/**
 * This machine's state root, as the kernel needs it. Minted only by `stateTree()` in
 * `service-identity.ts`, the one table of machine-state paths.
 */
export type StateRoot = {
  readonly state: StatePath;
  readonly blobs: StatePath;
  readonly derived: StatePath;
  readonly work: StatePath;
  readonly pages: StatePath;
  readonly runs: StatePath;
  readonly podlessRuns: StatePath;
  readonly t3: StatePath;
  readonly agent: StatePath;
  readonly peaWork: StatePath;
  readonly homesConfig: StatePath;
  readonly pluginDecisions: StatePath;
  readonly shippedPods: StatePath;
};
/** A proven home, bound to the machine whose blob store keeps what a write into it replaces (ADR 0037 rule 7). Minted by `stateTree(root).home(home)`. */
export type HomeRoot = Home & { readonly machine: StateRoot };
/** A named folder of machine state, minted by stateTree().directory(). */
export type StateDirectory = { readonly path: StatePath; readonly machine: StateRoot };

export type Stored<T> =
  | { kind: "ok"; value: T; sha256: string }
  | { kind: "missing" }
  | { kind: "kept"; reason: string };

/** An append-only log in machine state, decoded one line at a time. Minted only by `LogKind.in`. */
export type StoredLog<T> = {
  readonly schema: z.ZodType<T>;
  readonly path: StatePath;
  readonly place: string;
  readonly machine: StateRoot;
};
export type LogKind<T, Args extends readonly unknown[]> = {
  in(root: StateRoot | StateDirectory, ...args: Args): StoredLog<T>;
};

/** A derived folder is the one place that is a home for one caller and state for another. */
export type DerivedDir<P extends HomePath | StatePath = HomePath | StatePath> = {
  readonly path: P;
  readonly machine: StateRoot;
  readonly file: (name: string) => P;
};

export type HomeWrite =
  | { ok: true; sha256: string; priorSha256: string | null; priorBlob: string | null }
  | { ok: false; kind: "conflict"; actualSha256: string | null };
