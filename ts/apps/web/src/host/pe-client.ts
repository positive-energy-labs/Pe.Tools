import { createPeClient } from "@pe/host-contracts/agent/pe-api";
import { explicitHostFetch, hostFetch } from "@pe/web-kernel/host/runtime";

export const peClient = createPeClient("", hostFetch);
/** For requests that name their own selection (Compare sides, a fork's point): never the viewed point. */
export const explicitPeClient = createPeClient("", explicitHostFetch);
