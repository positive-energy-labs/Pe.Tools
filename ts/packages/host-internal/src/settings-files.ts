import { SETTING_TIERS, type SettingTier, type SettingTierRead } from "@pe/host-contracts/agent";
import { firmHome, noFirmHomeText } from "@pe/host-contracts/node/product-paths";
import { desktopHomeId, desktopProject, readSettingsFile } from "./home-files.ts";
import { basename, join } from "node:path";
import {
  userRoot,
  projectHomeAcceptance,
  projectHomeRefusalText,
  sharedDriveRoot,
} from "./target-homes.ts";

import { productPathNames } from "@pe/host-contracts/contracts";
import { firmOwner } from "./firm-file.ts";
import type { HostOffer } from "./product.ts";

export function projectSettingsHomeId(pointer: string | null | undefined): string | null {
  const home = projectHomeAcceptance(pointer);
  return home.kind === "bound" ? desktopProject(home).publicId : null;
}

export function tierHome(
  tier: SettingTier,
  pointer: string | null | undefined,
): Pick<SettingTierRead, "home" | "name" | "notFound"> {
  if (tier === "user") {
    const home = userRoot();
    return { home, name: basename(home) };
  }
  if (tier === "firm") {
    const firm = firmHome();
    const drive = sharedDriveRoot();
    return firm.root
      ? { home: firm.root, name: basename(drive ?? firm.root) }
      : { home: null, name: null, notFound: noFirmHomeText(firm) };
  }
  const accepted = projectHomeAcceptance(pointer);
  if (accepted.kind === "refused")
    return { home: null, name: null, notFound: projectHomeRefusalText(accepted.reason, pointer) };
  const { root, label } = desktopProject(accepted);
  return { home: root, name: label };
}

function settingLocation(tier: SettingTier, owner: string, pointer: string | null | undefined) {
  const at = tierHome(tier, pointer);
  if (at.home === null) return { tier, ...at, path: null, sha256: null };
  const path = join(
    at.home,
    productPathNames.homeSettingsDirectoryName,
    `${firmOwner.parse(owner)}.json`,
  );
  return { tier, ...at, path };
}

export function readTier(
  tier: SettingTier,
  owner: string,
  pointer: string | null | undefined,
): SettingTierRead {
  const at = settingLocation(tier, owner, pointer);
  return at.path === null ? at : { ...at, ...readSettingsFile(at.path) };
}

export function projectSettingTiers(
  owner: string,
  observations: readonly import("@pe/host-core").SettingTier[],
  pointer: string | null = null,
): SettingTierRead[] {
  return SETTING_TIERS.map((tier) => {
    const at = settingLocation(tier, owner, pointer);
    if (at.path === null || at.home === null) return { ...at, sha256: null };
    const id = desktopHomeId(tier, at.home);
    const observed = observations.find((row) => row.home.homeId === id && row.home.tier === tier);
    if (!observed)
      return {
        ...at,
        sha256: null,
        error: "The settings home was unavailable during discovery.",
      };
    const { sha256, problem, value } = observed;
    return {
      ...at,
      sha256,
      ...(problem !== null ? { error: problem } : sha256 !== null ? { json: value } : {}),
    };
  });
}

export const readSettingTiers = (owner: string, pointer?: string | null): SettingTierRead[] =>
  SETTING_TIERS.map((tier) => readTier(tier, owner, pointer));

export const jsonFiles: HostOffer["jsonFiles"] = {
  firmSettings: (owner) => readTier("firm", owner, null),
  at: readSettingsFile,
};
