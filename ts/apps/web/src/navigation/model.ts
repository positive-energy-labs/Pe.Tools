import {
  appRouteByPath,
  routePath as builtinRoutePath,
  type SurfaceShell,
} from "@pe/agent-contracts";
import { TOOLS } from "./catalogue";
import { publicRoutes } from "#/route/route-discovery";

// A registered route (builtin) answers from its authenticated declaration; the generated
// table covers routes not registered yet. Read at call time, never at import.
export const routePath = (key: string) =>
  publicRoutes.typed(key)?.data.address ?? builtinRoutePath(key);
const CATALOGUE = TOOLS;
/** Home and the shell's route icons. Without the global field, the pressed icon is the location. */
export function shellButtons(shell: SurfaceShell, pathname: string) {
  return [
    { path: shell.home.path, label: shell.home.label, iconKey: null },
    ...shell.icons.map((icon) => ({ ...icon, path: routePath(icon.route) })),
  ].map((button) => ({ ...button, pressed: shell.field !== "global" && button.path === pathname }));
}
export function locationLabel(path: string) {
  if (path === "/") return "Tools";
  const tool = CATALOGUE.find((entry) => path === entry.to || path.startsWith(`${entry.to}/`));
  return tool
    ? `${tool.title}${path === tool.to ? "" : ` / ${path.slice(tool.to.length + 1)}`}`
    : (publicRoutes.byAddress(path)?.manifest.name ?? appRouteByPath(path)?.title ?? path);
}
/** The URL is an explicit destination, never a carry-forward of another route's thread/target. */
export function admittedDestination(destination: string, origin: string): string | null {
  try {
    const url = new URL(destination, origin);
    return url.origin === new URL(origin).origin &&
      ["http:", "https:"].includes(url.protocol) &&
      (appRouteByPath(url.pathname) || publicRoutes.byAddress(url.pathname))
      ? `${url.pathname}${url.search}${url.hash}`
      : null;
  } catch (error) {
    console.warn("ts/apps/web/src/navigation/model.ts: fallback after failure", error);
    return null;
  }
}
