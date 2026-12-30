import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { expect, test } from "vite-plus/test";
import { routeAt } from "../../../apps/web/src/navigation/model.ts";
import { routeAddress, routeKeys, routeViewRoutes } from "@pe/host-contracts/agent";
import { appRouteByKey, appRouteByPath } from "@pe/host-contracts/agent";
import { routeManifest } from "@pe/host-contracts/agent/route-manifest";

const repo = resolve(import.meta.dirname, "../../../..");

test("the checked launch and web addresses agree with the declared route identities", () => {
  expect(new Set(routeKeys.map((key) => routeAddress(key).path)).size).toBe(routeKeys.length);
  for (const key of routeKeys) expect(routeAt(routeAddress(key).path)).toBe(key);
  for (const row of routeManifest) {
    expect(appRouteByKey(row.key)?.path).toBe(routeAddress(row.key).path);
    expect(appRouteByPath(row.path)?.key).toBe(row.key);
    for (const satellite of row.satellites) expect(routeAt(satellite.to)).toBeNull();
  }
  expect(routeAt("/pea")).toBe("chat");
  expect(appRouteByKey("pea")).toBeUndefined();
  expect(routeAt("/session-admin")).toBe("session-admin");
  expect(appRouteByKey("session-admin")).toBeUndefined();
  expect(routeViewRoutes).not.toContain("session-admin");
});

test("every web file route the frame mounts has a manifest entry", () => {
  const tree = readFileSync(join(repo, "ts/apps/web/src/routeTree.gen.ts"), "utf8");
  const paths = new Set([...tree.matchAll(/fullPath: "([^"]+)"/g)].map((match) => match[1]!));
  const undeclared = [...paths].filter((path) => path !== "/find" && !appRouteByPath(path));
  expect(paths.size).toBeGreaterThan(10);
  expect(undeclared).toEqual([]);
});

test("each Revit ribbon launch resolves to a registered web destination", () => {
  const launch = readFileSync(
    join(repo, "dotnet/Pe.App/Commands/PeTools/CmdProductLaunch.cs"),
    "utf8",
  );
  const routes = [...launch.matchAll(/override string Route => "([^"]+)";/g)];
  expect(routes).toHaveLength(8);
  for (const [, route] of routes) {
    const url = new URL(route, "http://localhost");
    expect(routeAt(url.pathname), route).toBeTruthy();
    if (url.search)
      expect(url.searchParams.get("view")).toMatch(/^(schedules|schedule-capture|families)$/);
  }
});
