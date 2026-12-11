import { peClient } from "./pe-client";
import { hostFetch } from "@pe/web-kernel/host/runtime";
/**
 * The machine's mutations other than update (`install.ts`): bootstrap alignment and the tray's
 * host verbs. Each is a plain call; the Machine reading is the only state, so success dirties it.
 */
import { refreshResource } from "./environment-state";
import type { ActionReceipt } from "@pe/host-contracts/agent";

export async function alignRevitBootstrap(
  year: string,
  confirmedVersion: string,
): Promise<ActionReceipt> {
  const response = await peClient.response("machine.bootstrap", {
    body: { id: crypto.randomUUID(), year, confirmedVersion },
  });
  if (!response.ok)
    throw Error((await response.text()) || `Alignment refused (${response.status}).`);
  const receipt = (await response.json()) as ActionReceipt;
  refreshResource({ kind: "machine" });
  return receipt;
}

/** The tray's Open window and Quit host. Only the tray carries the service token they need. */
export async function hostAdmin(verb: "window" | "shutdown"): Promise<string> {
  const response = await hostFetch(`/admin/${verb}`, { method: "POST" });
  if (!response.ok) throw Error(`/admin/${verb} refused (${response.status})`);
  return verb === "window" ? "window opened" : "host is shutting down";
}
