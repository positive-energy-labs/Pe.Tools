import { capabilitySourceStatusSchema } from "@pe/host-contracts/agent";
import { z } from "zod";

export type CapabilitySourceStatus = z.infer<typeof capabilitySourceStatusSchema>;
