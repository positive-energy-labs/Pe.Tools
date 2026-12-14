import { assertUniqueProductKeys } from "./assembly-checks.ts";
import { pageKeySchema, settingOwner } from "@pe/host-contracts/agent";
import type { SettingOwner } from "@pe/host-contracts/agent/setting-owners";
import { apertureGatewaySchema, defaultApertureGateway } from "@pe/host-contracts/aperture";
import { z } from "zod";

/** Stored value in `Settings/aperture.json`: an origin URL, or `false` at the user tier to stay off over a firm default. */
const apertureGatewaySettingSchema = z.union([apertureGatewaySchema, z.literal(false)]);

/** Platform settings have no sheet or product route. */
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
  // The Aperture gateway URL: firm/user tiers stay readable via settings.tiers.read, while writes
  // go exclusively through PUT /pe/aperture so probing and T3 provisioning stay in sync (P22).
  // Exception to generic Settings Undo (P46 fallback): generic `home_write` Undo restores only
  // `Settings/aperture.json` bytes and leaves T3's managed `aperture-*` provider instances out of
  // sync. Generic Undo is refused here until the single-owner reconcile redesign (owed next run)
  // lands; boundary: every non-managed setting owner keeps normal generic Settings Undo.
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
