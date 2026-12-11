import { expect, test } from "vite-plus/test";
import { routeDirectory } from "./route-directory.ts";
import { routeManifest } from "./route-manifest.ts";

test("routeDirectory derives every row from routeManifest", () => {
  expect(routeDirectory).toHaveLength(routeManifest.length);
  expect(routeDirectory.map((row) => row.key)).toEqual(routeManifest.map((row) => row.key));
});

test("route keys and addresses are unique, and every route teaches at least one pane", () => {
  expect(new Set(routeManifest.map((route) => route.key)).size).toBe(routeManifest.length);
  expect(new Set(routeManifest.map((route) => route.path)).size).toBe(routeManifest.length);
  for (const route of routeManifest)
    expect(Object.keys(route.panes), route.key).not.toHaveLength(0);
});
