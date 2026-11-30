import type { ReadContext } from "@pe/host-internal/read-graph";
import { expect, test, vi } from "vite-plus/test";
import { reads } from "./host.ts";
import { settingsSheet } from "./route.ts";

test("Settings lists and loads route settings without the platform ribbon setting", async () => {
  expect(settingsSheet.bindings).toHaveProperty(["setting.ducts.velocitySupplyFpm"]);
  expect(settingsSheet.bindings).not.toHaveProperty(["toolbar.ribbon"]);

  const tiers = vi.fn(async () => []);
  const ctx = { read: async () => ({}), files: { tiers } } as unknown as ReadContext;
  const data = await reads.machine.run(ctx, {});
  expect(tiers).toHaveBeenCalledWith("ducts", null);
  expect(tiers).not.toHaveBeenCalledWith("toolbar", null);
  expect(data.settings).not.toHaveProperty("toolbar");
});
