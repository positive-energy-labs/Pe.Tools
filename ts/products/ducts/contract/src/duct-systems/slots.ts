import { DUCTS_CRITERIA_CELLS, isCriteriaCell, type DuctFirmLine } from "../duct-inputs.ts";
import { slotLayer } from "../system-work.ts";
import type { SheetSlot } from "@pe/host-contracts/agent/slots";
import { settingLayer } from "@pe/host-contracts/agent/setting-owners";
import { sheetCells } from "@pe/host-contracts/agent/product";
import { ductsSettings } from "../product.ts";
import type { SettingTierRead } from "@pe/host-contracts/agent/tiered-setting";
import { product } from "./product.ts";

export type DesignSlotRead = {
  readonly firm?: DuctFirmLine;
  readonly settings?: Record<string, readonly SettingTierRead[]>;
  readonly network?: Parameters<typeof slotLayer>[0];
} | null;

const criteria = sheetCells(product);

export const designCalcSlot = {
  draft: true,
  bindings: {
    ...Object.fromEntries(
      Object.entries(ductsSettings)
        .filter(([, b]) => b.home.at === "setting" && b.home.path[0] !== "criteria")
        .map(([key, b]) => [
          key,
          {
            ...b,
            model: (read: DesignSlotRead) =>
              read?.network && b.home.path[0] === "parameters"
                ? slotLayer(read.network, b.home.path[1] ?? "")
                : settingLayer(b, read?.settings?.ducts),
          },
        ]),
    ),
    ...Object.fromEntries(
      Object.keys(DUCTS_CRITERIA_CELLS)
        .filter(isCriteriaCell)
        .flatMap((cell) => {
          const binding = criteria[cell];
          const setting = ductsSettings[`setting.ducts.${cell}`];
          if (!binding || !setting) return [];
          if (binding.home.at !== "local" && binding.home.at !== "store") return [];
          return [
            [
              cell,
              {
                ...binding,
                home: binding.home,
                per: "route" as const,
                model: (read: DesignSlotRead) => settingLayer(setting, read?.settings?.ducts),
              },
            ],
          ];
        }),
    ),
  },
} as const satisfies SheetSlot;
