export {
  homesConfigSchema,
  homesPatchSchema,
  homesStatusSchema,
  type HomesConfig,
} from "./homes-config.ts";

export type HomeTier = "user" | "project" | "firm";
export type Home = { readonly tier: HomeTier; readonly root: string };

export type HomeEntry = "missing" | "directory" | "file" | "link" | "unreadable";

export type HomeFacts = {
  readonly exists: (folder: string) => boolean;
  readonly entry: (path: string) => HomeEntry;
  readonly real: (folder: string) => string | null;
};

export type FirmHome = { readonly root: string | null; readonly looked: readonly string[] };
