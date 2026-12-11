import {
  DUCTS_CRITERIA_CELLS,
  isCriteriaCell,
  type DuctFirmLine,
  type DuctsInputs,
} from "@pe/ducts-contract/duct-inputs";
import { slotLayer } from "@pe/ducts-contract/system-work";
import { cellSource, type CellLayer, type SheetSlot } from "@pe/host-contracts/agent/slots";
import { settingLayer } from "@pe/host-contracts/agent/setting-owners";
import { sheetCells } from "@pe/host-contracts/agent/product";
import { ductsSettings, ENGINE_DEFAULT_NO_SHARED_ROOT } from "@pe/ducts-contract/product";
import type { SettingTierRead } from "@pe/host-contracts/agent/tiered-setting";
import { product } from "./product.ts";

export type DesignSlotRead = {
  readonly criteria?: DuctsInputs["criteria"];
  readonly firm?: DuctFirmLine;
  readonly settings?: Record<string, readonly SettingTierRead[]>;
  readonly network?: Parameters<typeof slotLayer>[0];
} | null;

const criteria = sheetCells(product);

/** Pure /duct-systems design sheet slot; shared by Host, Pea, and Browser. */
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
          if (!binding || (binding.home.at !== "local" && binding.home.at !== "store")) return [];
          return [
            [
              cell,
              {
                ...binding,
                home: binding.home,
                per: "route" as const,
                model: (read: DesignSlotRead): CellLayer | null => {
                  const [key, side] = DUCTS_CRITERIA_CELLS[cell].layer;
                  const at = read?.criteria?.[key],
                    resolved = side
                      ? (at as DuctsInputs["criteria"]["velocityLimitFpm"] | undefined)?.[side]
                      : (at as DuctsInputs["criteria"]["autoJoinGapIn"] | undefined);
                  if (!resolved || resolved.value == null) return null;
                  const refused =
                    (resolved.source === "default" || resolved.source === "firm") &&
                    read?.firm &&
                    "refused" in read.firm;
                  return {
                    value: resolved.value,
                    source: refused ? "default" : cellSource(resolved.source),
                    ref: refused ? ENGINE_DEFAULT_NO_SHARED_ROOT : (resolved.ref ?? undefined),
                    ...(resolved.units ? { unit: resolved.units } : {}),
                  };
                },
              },
            ],
          ];
        }),
    ),
  },
} as const satisfies SheetSlot;
