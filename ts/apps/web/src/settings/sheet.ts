import { settingsSlot } from "@pe/host-contracts/agent/slots";
import { settingOwners } from "@pe/product-catalog/contracts";

export const settingsSheet = settingsSlot(settingOwners);
