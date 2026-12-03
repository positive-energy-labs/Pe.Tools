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
