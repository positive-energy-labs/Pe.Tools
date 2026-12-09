/**
 * The Aperture gateway lane (ADR 0068, `wa-aperture-gateway`): Pe keeps only the gateway URL (a
 * `Settings/aperture.json` value at the firm or user tier). T3's settings own the provider instances
 * and the Aperture MCP entry it provisions; the model list is a reading, never stored. Browser-safe.
 */
import { z } from "zod";

/** An http(s) origin: no path, query or credentials, so instance ids derive from it stably. */
export const apertureGatewaySchema = z
  .string()
  .trim()
  .max(512)
  .refine((value) => {
    const url = URL.parse(value);
    return (
      !!url &&
      /^https?:$/.test(url.protocol) &&
      !url.username &&
      !url.password &&
      url.origin === value.replace(/\/$/, "")
    );
  }, "an http(s) origin such as https://aperture.example.ts.net");

export const apertureFamilies = ["messages", "responses"] as const;
export type ApertureFamily = (typeof apertureFamilies)[number];

/** `current`: T3 holds what the reading derives; `stale`: it holds something else; `missing`: absent;
 * `unchecked`: T3 holds a lane but the gateway did not answer, so it cannot be compared. */
const laneState = z.enum(["current", "stale", "missing", "unchecked"]);

export const apertureStatusSchema = z.strictObject({
  /** The gateway in force and the tier that set it; null when neither tier names one. */
  gateway: z.string().nullable(),
  from: z.enum(["user", "firm"]).nullable(),
  /** False when Pe runs outside T3, so there are no T3 settings to provision. */
  t3: z.boolean(),
  reading: z.discriminatedUnion("state", [
    z.strictObject({ state: z.literal("unconfigured") }),
    z.strictObject({ state: z.literal("unreachable"), problem: z.string() }),
    z.strictObject({
      state: z.literal("reachable"),
      /** Unlocked models the gateway pays for, per wire family. */
      models: z.record(z.enum(apertureFamilies), z.array(z.string())),
      /** Listed but locked or needing the client's own credential, so not provisioned. */
      withheld: z.number().int().nonnegative(),
    }),
  ]),
  lanes: z.array(
    z.strictObject({
      family: z.enum(apertureFamilies),
      instanceId: z.string(),
      label: z.string(),
      state: laneState,
      /** Whether the Aperture MCP (`<gateway>/v1/mcp`, named `aperture`) rides this lane. */
      mcp: z.boolean(),
    }),
  ),
});
export type ApertureStatus = z.infer<typeof apertureStatusSchema>;

/** Saving the gateway probes it first; a gateway that does not answer changes nothing. */
export const apertureSaveSchema = z.strictObject({ gateway: apertureGatewaySchema });
