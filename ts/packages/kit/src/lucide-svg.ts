import { icons } from "lucide-react";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";

/** Project a known Lucide asset for a surface that does not mount React. */
export function lucideSvg(key: string, size: number): string | undefined {
  if (!Object.hasOwn(icons, key)) return undefined;
  const Icon = icons[key as keyof typeof icons];
  return renderToStaticMarkup(createElement(Icon, { size, "aria-hidden": true }));
}
