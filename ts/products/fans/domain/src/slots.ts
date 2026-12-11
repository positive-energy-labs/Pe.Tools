import { receiptDrift } from "@pe/ducts-domain/calc/inputs";
import { suggestKind, suggestRole } from "@pe/ducts-domain/roster";
import { createFansCalcSlot, type FansSlotHelpers } from "@pe/fans-contract/slots";

const domainHelpers: FansSlotHelpers = {
  receiptDrift,
  suggestRole: (node) => suggestRole(node, suggestKind(node).kind),
};

/** Pre-wired /fans sheet slot with domain receipt-drift and role-suggestion helpers. */
export const fansDomainSlot = createFansCalcSlot(domainHelpers);

/** Extend the shared /fans sheet slot with presentation helpers (e.g. browser row labels). */
export const createFansDomainSlot = (overrides: FansSlotHelpers = {}) =>
  createFansCalcSlot({ ...domainHelpers, ...overrides });
