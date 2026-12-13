import { z } from "zod";
import { workFingerprintSchema } from "./route-types.ts";
/** registration-mismatch means the tab runs other route bytes than the host admitted,
 * typically an old tab after a Pod update. Reload the tab; never retry or reopen in place.
 * Every failure variant is terminal: failed -> end, with no later ready or ack. */
export const workFeedFailureSchema = z.discriminatedUnion("kind", [
  z.strictObject({
    kind: z.literal("registration-mismatch"),
    routeKey: z.string(),
    expected: workFingerprintSchema,
    received: workFingerprintSchema,
  }),
  z.strictObject({ kind: z.literal("failed"), code: z.string(), message: z.string() }),
]);
export type WorkFeedFailure = z.infer<typeof workFeedFailureSchema>;
export const workFeedFailureMessage = (failure: WorkFeedFailure): string =>
  failure.kind === "registration-mismatch"
    ? "Route bytes differ from the host registration. Reload this tab."
    : failure.message;
export const workAdmissionSchema = z.strictObject({
  routeKey: z.string(),
  fingerprint: workFingerprintSchema,
  reading: z.string().optional(),
});
export type WorkAdmission = z.infer<typeof workAdmissionSchema>;

/** ADR 0029 rule 10: transport cancellation alone cannot establish a native outcome. */
type NativeOutcome =
  | "never-dispatched"
  | "native-cancel-requested"
  | "native-acknowledged"
  | "committed"
  | "unknown-until-reconciled";
