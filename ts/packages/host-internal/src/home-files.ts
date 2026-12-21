import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import type { projectHomeAcceptance } from "./target-homes.ts";
import { sha256Hex } from "@pe/host-contracts/node/kinds";
import type { SettingTierRead } from "@pe/host-contracts/agent";

/** Logical ContentStore address, derived from the tier and resolved desktop root. */
export const desktopHomeId = (tier: string, root: string) =>
  `home_${sha256Hex(`${tier}\0${resolve(root)}`).slice(0, 16)}`;

/** An accepted pointer is the only input. Work and ribbon use publicId, Homes uses storageId. */
export function desktopProject(
  home: Extract<ReturnType<typeof projectHomeAcceptance>, { kind: "bound" }>,
) {
  const { pointer, root, identity } = home;
  return {
    pointer,
    root,
    identity,
    publicId: sha256Hex(`settings-home\0${identity}`),
    storageId: desktopHomeId("project", root),
    label: pointer.slice(pointer.lastIndexOf("/") + 1),
  } as const;
}

/**
 * The one reader of a `Settings/<owner>.json` file, in any home: absent (no hash and no error), or
 * its hash with its JSON object. A file that is not a JSON object is kept and reported, never used.
 */
export function readSettingsFile(path: string): Pick<SettingTierRead, "sha256" | "json" | "error"> {
  let bytes: Buffer;
  try {
    bytes = readFileSync(path);
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ENOENT"
      ? { sha256: null }
      : { sha256: null, error: String(error) };
  }
  const sha256 = sha256Hex(bytes);
  try {
    const json: unknown = JSON.parse(bytes.toString("utf8").replace(/^﻿/, ""));
    return json !== null && typeof json === "object" && !Array.isArray(json)
      ? { sha256, json }
      : { sha256, error: "The file is not a JSON object" };
  } catch (error) {
    return { sha256, error: String(error) };
  }
}
