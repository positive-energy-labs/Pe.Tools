import { settingLayer, type SheetSlot } from "@pe/host-contracts/agent/slots";
import type { SettingTierRead } from "@pe/host-contracts/agent/tiered-setting";
import { settingOwners } from "./product-contracts.generated.ts";

type SettingsSlotRead = { settings?: Record<string, readonly SettingTierRead[]> } | null;

/** Settings sheet slot built from the declared setting owners. */
export const settingsSheet: SheetSlot = {
  bindings: Object.fromEntries(
    Object.values(settingOwners).flatMap((owner) =>
      owner.bindings.map((b) => [
        b.name,
        {
          ...b,
          per: "route",
          model: (read: SettingsSlotRead) => settingLayer(b, read?.settings?.[b.home.owner]),
        },
      ]),
    ),
  ),
};
