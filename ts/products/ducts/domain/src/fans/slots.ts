import { receiptDrift } from "../calc/inputs.ts";
import { suggestKind, suggestRole } from "../roster.ts";
import { createFansCalcSlot, type FansSlotHelpers } from "@pe/ducts-contract/fans/slots";

const domainHelpers: FansSlotHelpers = {
  receiptDrift,
  suggestRole: (node) => suggestRole(node, suggestKind(node).kind),
};

export const fansDomainSlot = createFansCalcSlot(domainHelpers);

export const createFansDomainSlot = (overrides: FansSlotHelpers = {}) =>
  createFansCalcSlot({ ...domainHelpers, ...overrides });
