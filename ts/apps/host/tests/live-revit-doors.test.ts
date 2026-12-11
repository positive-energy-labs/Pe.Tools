import { mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  SHELL_TIMELINE_READ,
  settingsRouteState,
  shellTimelineSchema,
} from "@pe/host-contracts/agent";
import { tierHome } from "@pe/host-internal/settings-files";
import { memoryLanding, RouteWorkspace } from "@pe/runtime";
import { withInvocationContext } from "@pe/runtime/context";
import { expect, test, vi } from "vite-plus/test";
import { mkdtempSync } from "../../../tests/isolated-home/storage.ts";
import { createPeRoutes } from "../src/pe-routes.ts";
import { human } from "./callers.ts";
import { fixture, ref } from "./host-read-graph.test-support.ts";
import { removeTestRoot } from "./storage.ts";

// D05 (Windows): a home made by hand or by `acceptance.py` holds `settings\`, and /settings bound
// `Settings/ducts.json` 409. The folder is the contract's spelling; its disk casing is not the key.
test("/settings binds a home's Settings file over a lowercase settings folder", async () => {
  const root = mkdtempSync(join(tmpdir(), "pe-settings-casing-"));
  vi.stubEnv("PE_TOOLS_PRODUCT_HOME", root);
  vi.stubEnv("PE_TOOLS_SHARED_ROOT", join(root, "firm"));
  try {
    const home = tierHome("user", null).home!;
    mkdirSync(join(home, "settings"), { recursive: true });
    writeFileSync(join(home, "settings", "ducts.json"), '{"designFriction":0.07}');
    const registrations = [{ spec: settingsRouteState }];
    const workspace = new RouteWorkspace({
      registrations,
      store: {
        ...memoryLanding(),
        moveState: async () => false,
        getState: async () => null,
        setState: async () => {},
      },
    });
    const routes = createPeRoutes({ workspace, registrations });
    const bind = (file: string) =>
      withInvocationContext({ caller: human }, () =>
        routes.fetch(
          new Request(`http://host/pe/route-state/settings?file=${encodeURIComponent(file)}`),
        ),
      );
    const bound = await bind("user/Settings/ducts.json");
    expect(bound.status, await bound.clone().text()).toBe(200);
    expect(await bound.json()).toMatchObject({ route: "settings", revision: 0 });
    // Only the contract's spelling names the file: a second spelling would be a second Work.
    expect((await bind("user/settings/ducts.json")).status).toBe(400);
    // A caller-spelled name still binds only with its disk casing.
    const misspelled = await bind("user/Settings/Ducts.json");
    expect(misspelled.status).toBe(409);
    expect((await misspelled.json()).error.message).toMatch(/"ducts.json" on disk as "Ducts.json"/);
  } finally {
    vi.unstubAllEnvs();
    await removeTestRoot(root);
  }
});

// D06 (Revit 2026): /fans and /families answered `shell.timeline` 409 because the document's Work
// history bound the file routes (Settings, Pods) to the document too.
test("shell.timeline reads a document's history beside the file Work routes", async () => {
  const f = await fixture();
  try {
    expect(f.workspace.list().map(({ route }) => route)).toEqual(
      expect.arrayContaining(["fans", "families", "duct-systems", "settings", "pods"]),
    );
    const response = await f.probe({ read: SHELL_TIMELINE_READ, args: { document: ref } });
    expect(response.status, await response.clone().text()).toBe(200);
    expect(shellTimelineSchema.safeParse((await response.json()).value).success).toBe(true);
  } finally {
    await f.close();
  }
});

// D07: invalid read args are the caller's error (400), never a host failure (500).
test("a read's invalid args answer 400 InvalidRequest", async () => {
  const f = await fixture();
  try {
    const response = await f.probe({ read: "fans.calc", args: { target: ref, fan: 7 } });
    expect(response.status, await response.clone().text()).toBe(400);
    expect(await response.json()).toMatchObject({ kind: "InvalidRequest", problem: "read.input" });
    const unknown = await f.probe({ read: "fans.nope", args: {} });
    expect(unknown.status).toBe(400);
  } finally {
    await f.close();
  }
});
