export type HostLane = "dev" | "installed";

/** What a process was told about itself: by its parent's env/argv, the SDK, or its install manifest. */
export type RuntimeOwner = {
  readonly lane: HostLane;
  readonly sourceRoot: string | null;
  readonly installedRoot: string | null;
};
