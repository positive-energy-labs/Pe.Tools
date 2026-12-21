import type { z } from "zod";
import type { Immutable } from "@pe/host-contracts/agent/route-types";
import { workSchema } from "@pe/host-contracts/agent/work-schema";
import { elementSubjectRecord } from "../duct-inputs.ts";
import { fanCells, type FansWorkSchema } from "../work-cells.neutral.ts";
export { DUCT_UNIT_ROLES, type DuctFlow } from "../duct-inputs.ts";

export const fanWriteScopeMessage = "Choose a fan port in Write scope in Inputs, then plan again.";

export const fansDocumentSchema: FansWorkSchema = workSchema(fanCells, elementSubjectRecord);
export type FansRouteDocument = z.output<FansWorkSchema>;
export type FansDocument = Immutable<Omit<FansRouteDocument, "writeIntent">>;
export type DuctUnitRole = NonNullable<FansRouteDocument["roles"][string]["edit"]>["value"];
export const neutralFansWork = fansDocumentSchema.parse({});
