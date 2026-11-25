import { expect, test } from "vite-plus/test";
import { routeRegistry } from "../route/registry";

test("Versions is listed as a browser Place with no host work", () => {
  const versions = routeRegistry.versions?.module;
  expect(versions?.data).toMatchObject({
    address: "/versions",
    name: "Versions",
    needs: "nothing",
    directory: { exposure: "Main", listed: true, surfaces: { web: "full", pwa: "full" } },
    readings: {},
    verbs: {},
  });
  expect(versions?.spec.needs).toBe("browser");
  expect(versions?.spec.host).toBeUndefined();
});
