import { assertUniqueProductKeys } from "./assembly-checks.ts";
import { pageKeySchema, settingOwner } from "@pe/host-contracts/agent";
import type { SettingOwner } from "@pe/host-contracts/agent/setting-owners";
import { apertureGatewaySchema, defaultApertureGateway } from "@pe/host-contracts/aperture";
import { z } from "zod";

const apertureGatewaySettingSchema = z.union([apertureGatewaySchema, z.literal(false)]);

const platformSettingOwners = {
  toolbar: {
    bindings: [],
    ...settingOwner([
      {
        name: "toolbar.ribbon",
        label: "Ribbon Page",
        default: null,
        domain: { kind: "text", shape: pageKeySchema },
        home: {
          at: "setting",
          owner: "toolbar",
          path: ["ribbon"],
          tiers: ["firm", "project", "user"],
        },
      },
    ]),
  },
  aperture: {
    bindings: [],
    managedBy: "PUT /pe/aperture",
    undoRefusal: "Change the Aperture gateway from its card in Settings › Host.",
    ...settingOwner([
      {
        name: "aperture.gateway",
        label: "Aperture gateway",
        default: defaultApertureGateway,
        domain: { kind: "value", shape: apertureGatewaySettingSchema },
        home: { at: "setting", owner: "aperture", path: ["gateway"], tiers: ["firm", "user"] },
      },
    ]),
  },
} satisfies Record<string, SettingOwner>;

export function assembleSettingOwners(
  products: readonly { settingOwners: Readonly<Record<string, SettingOwner>> }[],
): Readonly<Record<string, SettingOwner>> {
  const owners = [platformSettingOwners, ...products.map((product) => product.settingOwners)];
  assertUniqueProductKeys("settings owner", owners);
  return Object.freeze(Object.assign({}, ...owners));
}
