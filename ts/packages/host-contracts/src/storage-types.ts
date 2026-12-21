import type { z } from "zod";
import type { Home } from "./homes.ts";
import type { HomePath, StatePath } from "./store-paths.ts";
export type { HomePath, StatePath } from "./store-paths.ts";

export type At = "home" | "state";
export type PathAt<A extends At> = { home: HomePath; state: StatePath }[A];

export type StateRoot = {
  readonly state: StatePath;
  readonly blobs: StatePath;
  readonly derived: StatePath;
  readonly work: StatePath;
  readonly pages: StatePath;
  readonly runs: StatePath;
  readonly podlessRuns: StatePath;
  readonly agent: StatePath;
  readonly peaWork: StatePath;
  readonly homesConfig: StatePath;
  readonly pluginDecisions: StatePath;
  readonly shippedPods: StatePath;
};
export type HomeRoot = Home & { readonly machine: StateRoot };
export type StateDirectory = { readonly path: StatePath; readonly machine: StateRoot };

export type Stored<T> =
  | { kind: "ok"; value: T; sha256: string }
  | { kind: "missing" }
  | { kind: "kept"; reason: string };

export type StoredLog<T> = {
  readonly schema: z.ZodType<T>;
  readonly path: StatePath;
  readonly place: string;
  readonly machine: StateRoot;
};
export type LogKind<T, Args extends readonly unknown[]> = {
  in(root: StateRoot | StateDirectory, ...args: Args): StoredLog<T>;
};

export type HomeWrite =
  | { ok: true; sha256: string; priorSha256: string | null; priorBlob: string | null }
  | { ok: false; kind: "conflict"; actualSha256: string | null };
