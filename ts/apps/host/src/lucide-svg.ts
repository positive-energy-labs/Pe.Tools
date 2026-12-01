import { icons, type LucideIconData } from "@lucide/icons";
import { buildLucideSvg } from "@lucide/icons/build";

const glyphs: Readonly<Partial<Record<string, LucideIconData>>> = icons;

/** Project a known Lucide glyph into the Page library. */
export function lucideSvg(key: string, size: number): string | undefined {
  if (!Object.hasOwn(glyphs, key)) return undefined;
  const icon = glyphs[key];
  if (!icon) return undefined;
  return buildLucideSvg(icon, {
    attributes: { width: String(size), height: String(size), "aria-hidden": "true" },
  });
}
