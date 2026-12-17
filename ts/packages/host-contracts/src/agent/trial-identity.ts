/**
 * An element a rehearsal created, as the host hands it out (ADR 0075, J9): `trial:<run>:<uniqueId>`
 * or `trial:<run>:#<elementId>`, never the bare Revit identity.
 *
 * Why a namespace and not a remembered list of bare ids: Revit may reuse a rolled-back ElementId,
 * and a UniqueId is the episode GUID plus that ElementId, so a remembered bare id could later name a
 * real element (and bar it forever). A namespaced id can never name a real element, and a real
 * write refuses it by its shape alone. The host mints it at one site (host-core
 * `rehearsal/trial.ts`); real-write boundaries refuse it through `trialIdentityIn`.
 *
 * Portable.
 */
import { z } from "zod";

const UUID = "[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}";
const TRIAL = `trial:${UUID}:(?:#-?[0-9]+|[0-9a-z][0-9a-z-]*)`;

export const trialIdentitySchema = z
  .string()
  .regex(new RegExp(`^${TRIAL}$`, "i"))
  .brand<"TrialIdentity">();
export type TrialIdentity = z.infer<typeof trialIdentitySchema>;

/** The one spelling of a created element of `run`: its UniqueId, or its ElementId as `#<id>`. */
export const trialIdentity = (run: string, element: string | number): TrialIdentity =>
  trialIdentitySchema.parse(
    `trial:${run}:${typeof element === "number" ? `#${element}` : element}`,
  );

const CONTAINED = new RegExp(TRIAL, "i");

/**
 * The first trial identity anywhere in a value bound for a real write (any string or object key,
 * embedded or whole, in any letter case), else null.
 */
export const trialIdentityIn = (value: unknown): string | null => {
  const stack: unknown[] = [value];
  while (stack.length > 0) {
    const next = stack.pop();
    if (typeof next === "string") {
      const hit = CONTAINED.exec(next);
      if (hit) return hit[0];
    } else if (Array.isArray(next)) stack.push(...next);
    else if (next !== null && typeof next === "object")
      for (const [key, inner] of Object.entries(next)) stack.push(key, inner);
  }
  return null;
};
