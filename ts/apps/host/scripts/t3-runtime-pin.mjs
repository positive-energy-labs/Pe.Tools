import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";

export const defaultManifest = resolve(import.meta.dirname, "../../../../product.payloads.json");

/** @param {string | undefined} manifestPath */
export function readManifestPin(manifestPath) {
  if (!manifestPath || !existsSync(manifestPath)) return {};
  const { payloads } = JSON.parse(readFileSync(manifestPath, "utf8"));
  const t3 = payloads?.find((payload) => payload.type === "VersionedApp" && payload.name === "t3");
  return {
    archive: typeof t3?.archive === "string" ? t3.archive.trim() : undefined,
    sha256: typeof t3?.sha256 === "string" ? t3.sha256.trim() : undefined,
  };
}

/** @param {string | undefined} archive */
export function t3ArchiveRevision(archive) {
  return archive?.match(/-([0-9a-f]{40})\.tar\.gz$/i)?.[1];
}
