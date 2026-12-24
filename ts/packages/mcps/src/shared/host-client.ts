import { createPeClient } from "@pe/host-contracts/agent/pe-api";
import { adoptTerminalContext, resolveHostBaseUrl } from "@pe/product-catalog/node/host-config";
import { contextFetch } from "@pe/runtime/context";

export async function hostClient(): Promise<ReturnType<typeof createPeClient>> {
  const base = resolveHostBaseUrl();
  await adoptTerminalContext();
  return createPeClient(base, contextFetch);
}
