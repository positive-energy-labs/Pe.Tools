import type { SettingOwner } from "@pe/host-contracts/agent/setting-owners";
import { settingOwners } from "@pe/product-catalog/contracts";

export const settingOwnerOf = (owner: string): SettingOwner | undefined =>
  Object.hasOwn(settingOwners, owner) ? settingOwners[owner] : undefined;
export const settingOwnerNames = (): readonly string[] => Object.keys(settingOwners);
