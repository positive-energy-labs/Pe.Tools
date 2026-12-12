export {
  homesConfigSchema,
  homesPatchSchema,
  homesStatusSchema,
  type HomesConfig,
  type HomesStatus,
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

/** Why a pointer names no project home. The C# twin (`ProductPathing.ProjectHomeRefusal`) names the same set. */
export type ProjectHomeRefusal =
  | "no-pointer"
  | "no-firm-home"
  | "invalid-pointer"
  | "project-missing"
  | "outside-shared-root"
  | "child-file"
  | "child-link"
  | "child-unreadable"
  | "firm-alias";

/**
 * Whether a pointer names a project home. `root` is `<shared drive root>\<pointer>\Pe.Tools`;
 * `identity` is its canonical path (the real project folder plus `Pe.Tools`), which exists before
 * the child does and stays the same once it is created.
 */
export type ProjectHomeAcceptance =
  | { readonly kind: "bound"; readonly root: string; readonly identity: string }
  | { readonly kind: "refused"; readonly reason: ProjectHomeRefusal };

export type HomesInput = {
  /** `data.path` of the target document's project-home blob; absent or unusable is unbound. */
  readonly pointer?: string | null;
  /** Replaces the machine's facts (tests, the shared fixture). */
  readonly facts?: HomeFacts;
};

/** How a home was found. */
export type HomeFound = "documents" | "override" | "config" | "pointer" | "default";
export type FoundHome = Home & { readonly found: HomeFound };

export type ResolveHomesOptions = {
  signal?: AbortSignal;
  onUser?: (root: string) => void;
  onFirm?: (firm: FirmHome) => void;
  onPending?: (paths: readonly string[]) => void;
};

/**
 * One segment of a stored project pointer (homes freeze shape 4), the twin of C#
 * `ProductPathing.IsProjectPointer`, which the model blob also uses. Strict, with no trimming:
 * not empty; no control, format, surrogate, line or paragraph separator character anywhere; none
 * of `\ / : * ? " < > |`; no space separator at either end; no trailing dot (so not `.` or `..`).
 */
export const stableProjectSegment = (segment: string) =>
  segment !== "" &&
  !/[\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}\\\/:*?"<>|]/u.test(segment) &&
  !/^\p{Zs}|\p{Zs}$/u.test(segment) &&
  !segment.endsWith(".");
