import { discoveryMachine } from "@pe/agent-contracts";
import type { ReadContext } from "@pe/host-internal/read-graph";
import { settingOwners } from "@pe/mcps/product-contracts";
import { expect, test, vi } from "vite-plus/test";
import { machineFixture } from "../../../../packages/agent-contracts/tests/machine-fixture.ts";
import { reads } from "./host.ts";
import { settingsSheet } from "./route.ts";

test("Settings lists and loads route settings without the platform ribbon setting", async () => {
  const routeOwners = Object.entries(settingOwners).filter(([, { bindings }]) => bindings.length);
  expect(routeOwners.length).toBeGreaterThan(0);
  expect(Object.keys(settingsSheet.bindings)).toEqual(
    routeOwners.flatMap(([, { bindings }]) => bindings.map(({ name }) => name)),
  );
  expect(settingsSheet.bindings).not.toHaveProperty(["toolbar.ribbon"]);

  const unexpected = () => {
    throw Error("Unexpected settings read");
  };
  const tiers = vi.fn<ReadContext["files"]["tiers"]>(async () => []);
  const ctx: ReadContext = {
    read: async (node) =>
      ("data" in node ? node.data : node.output).parse(discoveryMachine(machineFixture())),
    files: { firm: unexpected, tiers },
    work: unexpected,
    native: unexpected,
    collect: unexpected,
    compute: unexpected,
  };
  const data = await reads.machine.run(ctx, {});
  expect(tiers.mock.calls).toEqual(routeOwners.map(([owner]) => [owner, null]));
  expect(tiers).not.toHaveBeenCalledWith("toolbar", null);
  expect(data.settings).not.toHaveProperty("toolbar");
});
