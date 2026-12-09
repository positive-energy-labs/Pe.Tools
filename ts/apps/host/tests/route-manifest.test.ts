import { expect, test } from "vite-plus/test";
import { routeManifest } from "@pe/agent-contracts/route-manifest";
import { routeRegistry } from "../src/routes.generated.ts";

// Until Step B deletes the route declarations, the manifest must say what the host registry enrolls.
test("the manifest states each registered route's address, panes, need and kind", () => {
  const declared = Object.values(routeRegistry).map(({ key, host: { data } }) => ({
    key,
    kind: data.work ? "work" : Object.keys(data.readings).length ? "read" : "static",
    needs: data.needs,
    path: data.address,
    title: data.name,
    panes: Object.fromEntries(
      Object.entries(data.panes).map(([id, pane]) => [
        id,
        { title: pane.label, purpose: pane.purpose },
      ]),
    ),
  }));
  const stated = routeManifest.map(({ key, kind, needs, path, title, panes }) => ({
    key,
    kind,
    needs,
    path,
    title,
    panes,
  }));
  const byKey = (a: { key: string }, b: { key: string }) => a.key.localeCompare(b.key);
  expect([...stated].sort(byKey)).toEqual(declared.sort(byKey));
});
