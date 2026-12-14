import { product } from "@pe/ducts-contract/product/duct-systems";
import { ductsRefresh, ductsRulings, type DuctActionDependencies } from "../action-runtime.ts";
import { implement } from "@pe/host-internal/product";
import { assignFan, heal } from "./actions.ts";
import { ductSystemsCoreReads } from "./index.ts";

export const host = implement<typeof product, DuctActionDependencies>(product, {
  readings: ductSystemsCoreReads,
  commands: {
    "ducts.refresh": ductsRefresh,
    "ducts.plan-heal": heal("ducts.plan-heal", "seal"),
    "ducts.apply-heal": heal("ducts.apply-heal", "apply"),
    "ducts.rehearse-heal": heal("ducts.rehearse-heal", "rehearse"),
    "ducts.plan-assign-fan": assignFan("ducts.plan-assign-fan", "seal"),
    "ducts.apply-assign-fan": assignFan("ducts.apply-assign-fan", "apply"),
    "ducts.rehearse-assign-fan": assignFan("ducts.rehearse-assign-fan", "rehearse"),
    "sheet.plan": ductsRulings("sheet.plan", "plan"),
    "sheet.apply": ductsRulings("sheet.apply", "apply"),
  },
});
