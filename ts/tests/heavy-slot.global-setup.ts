/**
 * Vitest global setup for suites without isolated-home (repo-guards, kit) so direct `vp test`
 * runs still acquire a host-wide heavy slot and inherit cleanly when nested under verify/gate.
 */
import { basename } from "node:path";
import { acquireHeavySlotHold } from "./local-workers.ts";

export default async function holdHeavySlot() {
  const kind = basename(process.cwd()) === "repo-guards" ? "guards" : "suite";
  return await acquireHeavySlotHold(kind);
}
