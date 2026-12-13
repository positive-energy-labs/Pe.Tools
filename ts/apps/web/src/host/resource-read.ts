import type { readingRequestSchema } from "@pe/host-contracts/agent";
import type { ReadDefinition } from "@pe/host-core/reads";
import type { z } from "zod";

export type ResourceRead = ReadDefinition<z.output<typeof readingRequestSchema>, unknown>["run"];
