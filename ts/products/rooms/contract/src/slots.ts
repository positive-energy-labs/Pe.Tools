import type { z } from "zod";
import { sheetCells } from "@pe/host-contracts/agent/product";
import type { SheetBinding, SheetSlot } from "@pe/host-contracts/agent/slots";
import { product, ROOM_FIELDS } from "./product.ts";

export type RoomsSlotRead =
  | Pick<NonNullable<z.output<typeof product.routes.rooms.core.output>["value"]>["data"], "regions">
  | null
  | undefined;

const fieldLabels = sheetCells(product);
const regionOf = (read: RoomsSlotRead, row: string | undefined) =>
  read?.regions.find((region) => region.subject === row);

/** Pure Rooms sheet slot; shared by Host, Pea, and Browser. */
export const roomsSheetSlot: SheetSlot = {
  draft: true,
  bindings: Object.fromEntries(
    ROOM_FIELDS.map((name): [string, SheetBinding] => {
      const { domain, label, home } = fieldLabels[name];
      return [
        name,
        {
          domain,
          label,
          home,
          per: "subject",
          rowLabel: (read, row) =>
            `${label} of ${regionOf(read as RoomsSlotRead, row)?.name || "room"}`,
          model: (read, row) => {
            const region = regionOf(read as RoomsSlotRead, row);
            return region ? { value: region[name] } : null;
          },
        },
      ];
    }),
  ),
};
