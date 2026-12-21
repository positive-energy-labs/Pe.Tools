import { z } from "zod";

export const TRIAL_IDENTITY_PATTERN =
  "trial:[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}:(?:#-?[0-9]+|[0-9a-zA-Z][0-9a-zA-Z-]*)";

export const trialIdentitySchema = z
  .string()
  .regex(new RegExp(`^${TRIAL_IDENTITY_PATTERN}$`))
  .brand<"TrialIdentity">();
export type TrialIdentity = z.infer<typeof trialIdentitySchema>;
