/**
 * The public spelling of an element a rehearsal created (ADR 0075, J9): `trial:<run>:<uniqueId>`
 * or `trial:<run>:#<elementId>`. It can never name a real element, so a real write refuses it by
 * its shape alone. Host Core mints and recognises it; the host's rehearsed answers type their
 * created-element positions with it (`RehearsalAnswer`); a caller decodes it with this schema.
 */
import { z } from "zod";

/**
 * The run's UUID, then `#<ElementId>` or the UniqueId. Both letter cases are spelled out: the same
 * text is the JSON Schema pattern the catalog publishes, and a JSON Schema pattern carries no flags.
 */
export const TRIAL_IDENTITY_PATTERN =
  "trial:[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}:(?:#-?[0-9]+|[0-9a-zA-Z][0-9a-zA-Z-]*)";

export const trialIdentitySchema = z
  .string()
  .regex(new RegExp(`^${TRIAL_IDENTITY_PATTERN}$`))
  .brand<"TrialIdentity">();
export type TrialIdentity = z.infer<typeof trialIdentitySchema>;
