import { createPeClient } from "@pe/host-contracts/agent/pe-api";
import { explicitHostFetch, hostFetch } from "@pe/web-kernel/host/runtime";

export const peClient = createPeClient("", hostFetch);
export const explicitPeClient = createPeClient("", explicitHostFetch);
