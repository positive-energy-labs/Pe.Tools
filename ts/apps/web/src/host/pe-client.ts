import { createPeClient } from "@pe/host-contracts/agent/pe-api";
import { hostFetch } from "@pe/web-kernel/host/runtime";

export const peClient = createPeClient("", hostFetch);
