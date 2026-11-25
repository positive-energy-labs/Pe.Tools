import { expect, test } from "vite-plus/test";
import { routeRegistry } from "../route/registry";
test("typed routes expose discovery data without body, seed or Work-reading adapters", () => {
  for (const { module } of Object.values(routeRegistry)) {
    expect("spec" in module).toBe(true);
    expect(module.data.seeds).toEqual({});
    expect(Object.values(module.data.readings).some((read) => read.kind === "work")).toBe(false);
  }
  expect(routeRegistry.home!.module.data.address).toBe("/");
});

test("the desk owns the open-work address and machine controls have no surface", () => {
  const routes = Object.values(routeRegistry).map(({ module }) => module.data);
  expect(routes.map(({ address }) => address)).not.toContain("/open");
  expect(routes.map(({ address }) => address)).not.toContain("/sessions");
  const machine = routes.find(({ key }) => key === "machine-controls");
  expect(machine?.directory.surfaces).toEqual({ web: false, pwa: false, tray: false });
  expect(
    Object.values(machine?.verbs ?? {})
      .map(({ entry }) => entry)
      .sort(),
  ).toEqual([
    "instances.close",
    "instances.open",
    "instances.restart",
    "instances.start",
    "instances.stop",
  ]);
});
