import { appRouteByPath, routeKeys, routePath, type SurfaceShell } from "@pe/host-contracts/agent";
import { routeDeclarations, routeManifest } from "@pe/host-contracts/agent/route-manifest";

/** Window subjects use exact addresses, including routes outside the manifest. */
export const routeAt = (pathname: string) =>
  routeKeys.find((key) => routeDeclarations[key].path === pathname) ?? null;

/** Home and the shell's route icons. Without the global field, the pressed icon is the location. */
export function shellButtons(shell: SurfaceShell, pathname: string) {
  return [
    { path: shell.home.path, label: shell.home.label, iconKey: null },
    ...shell.icons.map((icon) => ({ ...icon, path: routePath(icon.route) })),
  ].map((button) => ({ ...button, pressed: shell.field !== "global" && button.path === pathname }));
}

export function locationLabel(path: string) {
  if (path === "/") return "Tools";
  const tool = routeManifest.find(
    (entry) => entry.listed && (path === entry.path || path.startsWith(`${entry.path}/`)),
  );
  return tool
    ? `${tool.title}${path === tool.path ? "" : ` / ${path.slice(tool.path.length + 1)}`}`
    : (appRouteByPath(path)?.title ?? path);
}

/** The URL is an explicit destination, never a carry-forward of another route's thread/target. */
export function admittedDestination(destination: string, origin: string): string | null {
  try {
    const url = new URL(destination, origin);
    return url.origin === new URL(origin).origin &&
      ["http:", "https:"].includes(url.protocol) &&
      appRouteByPath(url.pathname)
      ? `${url.pathname}${url.search}${url.hash}`
      : null;
  } catch (error) {
    console.warn("ts/apps/web/src/navigation/model.ts: fallback after failure", error);
    return null;
  }
}
