import { hostFetch } from "@pe/web-kernel/host/runtime";

/** The tray's Open window and Quit host. Only the tray carries the service token they need. */
export async function hostAdmin(verb: "window" | "shutdown"): Promise<string> {
  const response = await hostFetch(`/admin/${verb}`, { method: "POST" });
  if (!response.ok) throw Error(`/admin/${verb} refused (${response.status})`);
  return verb === "window" ? "window opened" : "host is shutting down";
}
