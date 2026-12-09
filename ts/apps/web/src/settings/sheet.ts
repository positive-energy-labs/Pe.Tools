import { settingLayer, type SheetSlot } from "@pe/agent-contracts/slots";
import type { SettingTierRead } from "@pe/agent-contracts/tiered-setting";
import { settingOwners } from "@pe/mcps/product-contracts";

type SettingsRead = { settings?: Record<string, readonly SettingTierRead[]> } | null;
export const settingsSheet = {
  bindings: Object.fromEntries(
    Object.values(settingOwners).flatMap((owner) =>
      owner.bindings.map((b) => [
        b.name,
        {
          ...b,
          per: "route",
          model: (read: SettingsRead) => settingLayer(b, read?.settings?.[b.home.owner]),
        },
      ]),
    ),
  ),
} as const satisfies SheetSlot;
