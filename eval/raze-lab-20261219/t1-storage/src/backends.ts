import type { Store } from "./model.ts";
import { CasStore } from "./store-cas.ts";
import { GitStore } from "./store-git.ts";
import { SqliteStore } from "./store-sqlite.ts";

/** The three challengers, then D: a re-implementation of the shape Living Project uses today. */
export const BACKENDS = ["cas", "sqlite", "git", "hybrid"] as const;
export type Backend = (typeof BACKENDS)[number];

export const LABEL: Record<Backend, string> = {
  cas: "A folder + CAS + journal",
  sqlite: "B single-file SQLite",
  git: "C bare Git + thin index",
  hybrid: "D today's shape: SQLite rows + blob folder",
};
export const SHARE_EXT: Record<Backend, string> = { cas: "peshare.tar", sqlite: "peshare.sqlite", git: "peshare.bundle", hybrid: "peshare.sqlite" };

const impl: Record<Backend, { init(dir: string): Promise<Store>; open(dir: string): Promise<Store> }> = {
  cas: CasStore,
  sqlite: { init: (d) => SqliteStore.init(d), open: (d) => SqliteStore.open(d) },
  git: GitStore,
  hybrid: { init: (d) => SqliteStore.init(d, true), open: (d) => SqliteStore.open(d, true) },
};

export const initStore = (backend: string, dir: string): Promise<Store> => impl[backend as Backend].init(dir);
export const openStore = (backend: string, dir: string): Promise<Store> => impl[backend as Backend].open(dir);
