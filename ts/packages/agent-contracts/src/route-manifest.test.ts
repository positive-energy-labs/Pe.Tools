import { expect, test } from "vite-plus/test";
import { routeDirectory } from "./generated/route-directory.ts";
import { routeManifest } from "./route-manifest.ts";

// Until Step B deletes the route declarations, the manifest must say what they generate.
test("the manifest carries every route's generated directory row, word for word", () => {
  const stated = routeManifest.map(({ key, kind: _, needs: __, panes: ___, ...row }) => {
    const { product, ...directory } = { product: undefined, ...row };
    return { key, ...(product ? { product } : {}), directory };
  });
  expect(stated).toEqual(routeDirectory);
});

test("route keys and addresses are unique, and every route teaches at least one pane", () => {
  expect(new Set(routeManifest.map((route) => route.key)).size).toBe(routeManifest.length);
  expect(new Set(routeManifest.map((route) => route.path)).size).toBe(routeManifest.length);
  for (const route of routeManifest)
    expect(Object.keys(route.panes), route.key).not.toHaveLength(0);
});
