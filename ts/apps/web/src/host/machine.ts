import { peClient } from "./pe-client";
import { hostFetch } from "@pe/web-kernel/host/runtime";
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

export async function hostAdmin(verb: "window" | "shutdown"): Promise<string> {
  const response = await hostFetch(`/admin/${verb}`, { method: "POST" });
  if (!response.ok) throw Error(`/admin/${verb} refused (${response.status})`);
  return verb === "window" ? "window opened" : "host is shutting down";
}
