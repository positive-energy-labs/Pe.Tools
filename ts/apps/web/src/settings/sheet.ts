import { settingsSlot } from "@pe/host-contracts/agent/slots";
import { settingOwners } from "@pe/mcps/product-contracts";

export const settingsSheet = settingsSlot(settingOwners);
