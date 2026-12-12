import { stableProjectSegment } from "../homes.ts";
import { productPath } from "./windows-path.ts";

/** A strict descendant expressed as a portable model pointer. */
export function portableProjectPath(root: string, project: string): string | null {
  const path = productPath(root);
  if (path !== productPath(project)) return null;
  const { isAbsolute, relative, sep } = path;
  const away = relative(root, project);
  if (isAbsolute(away) || away === ".." || away.startsWith(`..${sep}`)) return null;
  const segments = away.split(sep);
  if (segments.some((segment) => !stableProjectSegment(segment))) return null;
  return segments.join("/");
}
