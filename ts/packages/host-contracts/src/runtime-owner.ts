export type HostLane = "dev" | "installed";

export type RuntimeOwner = {
  readonly lane: HostLane;
  readonly sourceRoot: string | null;
  readonly installedRoot: string | null;
};
