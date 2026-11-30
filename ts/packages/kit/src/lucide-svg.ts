import { icons, type LucideIcon } from "lucide-react";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";

const glyphs: Readonly<Partial<Record<string, LucideIcon>>> = icons;

/** Project a known Lucide asset for a surface that does not mount React. */
export function lucideSvg(key: string, size: number): string | undefined {
  if (!Object.hasOwn(glyphs, key)) return undefined;
  const Icon = glyphs[key];
  if (!Icon) return undefined;
  return renderToStaticMarkup(createElement(Icon, { size, "aria-hidden": true }));
}
