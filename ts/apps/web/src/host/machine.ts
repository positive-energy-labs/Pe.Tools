import { hostFetch } from "@pe/web-kernel/host/runtime";

export async function hostAdmin(verb: "window" | "shutdown"): Promise<string> {
  const response = await hostFetch(`/admin/${verb}`, { method: "POST" });
  if (!response.ok) throw Error(`/admin/${verb} refused (${response.status})`);
  return verb === "window" ? "window opened" : "host is shutting down";
}
