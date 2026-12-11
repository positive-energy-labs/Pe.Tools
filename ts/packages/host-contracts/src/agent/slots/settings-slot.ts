import type { SettingOwner } from "../setting-owners.ts";
import type { SettingTierRead } from "../tiered-setting.ts";
import { settingLayer, type SheetSlot } from "./sheet.ts";

export type SettingsSlotRead = { settings?: Record<string, readonly SettingTierRead[]> } | null;

/** Pure Settings sheet slot built from declared setting owners. */
export const settingsSlot = (owners: Readonly<Record<string, SettingOwner>>): SheetSlot => ({
  bindings: Object.fromEntries(
    Object.values(owners).flatMap((owner) =>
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
});
