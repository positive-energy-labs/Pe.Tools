import {
  domainOfData,
  settingLayer,
  type SheetSlot,
  type SheetSlotData,
} from "@pe/host-contracts/agent/slots";
import type { SettingOwner } from "@pe/host-contracts/agent/setting-owners";
import type { SettingTierRead } from "@pe/host-contracts/agent/tiered-setting";
import { settingOwner, settingOwnerNames } from "./product-contracts.generated.ts";

type SettingsSlotRead = { settings?: Record<string, readonly SettingTierRead[]> } | null;
const bound = (b: SettingOwner["bindings"][number]) => ({
  ...b,
  per: "route" as const,
  model: (read: SettingsSlotRead) => settingLayer(b, read?.settings?.[b.home.owner]),
});

export const settingsSheet = (served: SheetSlotData["bindings"] = {}): SheetSlot => {
  const known = Object.fromEntries(
    settingOwnerNames().flatMap((owner) =>
      settingOwner(owner)!.bindings.map((b) => [b.name, bound(b)]),
    ),
  );
  return {
    bindings: {
      ...Object.fromEntries(
        Object.entries(served).flatMap(
          ([name, { home, domain, label = name, default: fallback }]) =>
            home.at === "setting" && !known[name]
              ? [
                  [
                    name,
                    bound({ name, label, default: fallback, home, domain: domainOfData(domain) }),
                  ],
                ]
              : [],
        ),
      ),
      ...known,
    },
  };
};
