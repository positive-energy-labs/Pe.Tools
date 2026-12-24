import { fanRoster, networkCalcsBody } from "./index.ts";
import { product } from "@pe/ducts-contract/product/fans";
import { implement } from "@pe/host-internal/product";
import { fanLosses } from "./actions.ts";
import { putBackFans, writtenFans } from "./put-back.ts";
import type { DuctActionDependencies } from "../action-runtime.ts";
import { ductCalc, fanCalcBreakdown, fanPressureRows } from "./fan-calc.ts";
import { fansCalc } from "./host.ts";

export const host = implement<typeof product, DuctActionDependencies>(product, {
  readings: {
    roster: fanRoster,
    calc: fansCalc,
    overview: fanPressureRows,
    calcDetail: ductCalc,
    calcBreakdown: fanCalcBreakdown,
    networkCalcs: networkCalcsBody,
  },
  commands: {
    "fans.written": writtenFans,
    "fans.plan-put-back": putBackFans("fans.plan-put-back"),
    "fans.put-back": putBackFans("fans.put-back"),
    "sheet.plan": fanLosses("sheet.plan", "plan"),
    "sheet.apply": fanLosses("sheet.apply", "apply"),
  },
});
