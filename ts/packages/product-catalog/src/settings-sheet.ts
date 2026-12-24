import { settingLayer, type SheetSlot } from "@pe/host-contracts/agent/slots";
import type { SettingTierRead } from "@pe/host-contracts/agent/tiered-setting";
import { settingOwner, settingOwnerNames } from "./product-contracts.generated.ts";

type SettingsSlotRead = { settings?: Record<string, readonly SettingTierRead[]> } | null;

export const settingsSheet: SheetSlot = {
  bindings: Object.fromEntries(
    settingOwnerNames.flatMap((owner) =>
      settingOwner(owner)!.bindings.map((b) => [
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
