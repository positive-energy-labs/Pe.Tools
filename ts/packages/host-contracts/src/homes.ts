export {
  homesConfigSchema,
  homesPatchSchema,
  homesStatusSchema,
  type HomesConfig,
} from "./homes-config.ts";

export type HomeTier = "user" | "project" | "firm";
export type Home = { readonly tier: HomeTier; readonly root: string };

/** What one path is, read without following a link at that path. */
export type HomeEntry = "missing" | "directory" | "file" | "link" | "unreadable";

/** What the resolver reads from the machine. A test, and the fixture shared with C#, supply their own. */
export type HomeFacts = {
  /** The firm home rule: the folder is a directory, links followed. */
  readonly exists: (folder: string) => boolean;
  /** The entry at a path itself (a junction or symlink is `link`, never followed). */
  readonly entry: (path: string) => HomeEntry;
  /** The folder's canonical path with every link resolved; null when it cannot be resolved. */
  readonly real: (folder: string) => string | null;
};

export type FirmHome = { readonly root: string | null; readonly looked: readonly string[] };
