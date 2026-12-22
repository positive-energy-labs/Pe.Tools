import { homedir } from "node:os";
import { join } from "node:path";

export const sharedCache = (kind: string): string =>
  join(
    (process.platform === "win32" && process.env.LOCALAPPDATA) ||
      process.env.XDG_CACHE_HOME ||
      join(homedir(), ".cache"),
    "Pe.Tools",
    kind,
  );
