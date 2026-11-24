import { opendir } from "node:fs/promises";
import { join } from "node:path";
import { noFirmHomeText, type FirmHome } from "@pe/host-contracts/product-paths";
import { note, sha256Hex, type StateRoot } from "@pe/host-contracts/kinds";
import { hostState } from "./host-ownership.ts";

/** The Place a no-firm-home notice is filed under; its row is a finding, not a file that did not decode. */
export const FIRM_HOME_PLACE = "Firm home";
export const EARLIER_WORK_PLACE = "Work saved by an earlier version";
/** A setting saved at a home tier (homes MAP slice 6b): the row says what happened; nothing was refused. */
export const SETTING_WRITE_PLACE = "Setting saved";

async function holdsFileAsync(path: string): Promise<boolean> {
  for await (const entry of await opendir(path))
    if (entry.isFile() || (entry.isDirectory() && (await holdsFileAsync(join(path, entry.name)))))
      return true;
  return false;
}

/** Run after the async home census; old Work is noticed without blocking requests. */
export async function noteEarlierWork(
  user: string,
  machine: StateRoot = hostState(),
): Promise<void> {
  const path = join(user, "Work");
  try {
    if (await holdsFileAsync(path)) noteEarlierWorkFinding(path, machine);
  } catch (error) {
    if (!(error instanceof Error && "code" in error && error.code === "ENOENT"))
      console.warn(`Could not check earlier Work at '${path}': ${String(error)}`);
  }
}

function noteEarlierWorkFinding(path: string, machine: StateRoot) {
  note(machine, {
    class: "keep",
    place: EARLIER_WORK_PLACE,
    path,
    sha256: sha256Hex("earlier-version-work-folder"),
    reason: `Work saved by an earlier version is at ${path}. This version no longer reads it. Nothing was changed or deleted. You may delete the folder.`,
  });
}

/**
 * Tell a person once to set their firm home in Settings. Repeated starts de-duplicate the notice.
 */
export function noteNoFirmHome(firm: FirmHome, machine: StateRoot = hostState()): void {
  const places = firm.looked;
  const path = places[0];
  if (firm.root || !path) return;
  const reason = noFirmHomeText(firm);
  note(machine, {
    class: "keep",
    place: FIRM_HOME_PLACE,
    path,
    sha256: sha256Hex(reason),
    reason,
  });
}
