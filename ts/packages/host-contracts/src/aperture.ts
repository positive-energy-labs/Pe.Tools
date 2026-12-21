import { z } from "zod";

const safeHost = /^(?:[A-Za-z0-9.-]+|\[[0-9a-fA-F:.]+\])$/;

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
      safeHost.test(url.hostname) &&
      /^\d*$/.test(url.port) &&
      url.origin === value.replace(/\/$/, "")
    );
  }, "an http(s) origin such as https://aperture.example.ts.net");

export const defaultApertureGateway = "https://aperture.taila03488.ts.net";

export const apertureFamilies = ["messages", "responses"] as const;

const laneState = z.enum(["current", "stale", "missing", "unchecked"]);

export const apertureStatusSchema = z.strictObject({
  gateway: z.string().nullable(),
  from: z.enum(["user", "firm"]).nullable(),
  firmGateway: z.string().nullable(),
  t3: z.boolean(),
  reading: z.discriminatedUnion("state", [
    z.strictObject({ state: z.literal("unconfigured") }),
    z.strictObject({ state: z.literal("off") }),
    z.strictObject({ state: z.literal("unreachable"), problem: z.string() }),
    z.strictObject({
      state: z.literal("reachable"),
      models: z.record(z.enum(apertureFamilies), z.array(z.string())),
      withheld: z.number().int().nonnegative(),
    }),
  ]),
  lanes: z.array(
    z.strictObject({
      family: z.enum(apertureFamilies),
      instanceId: z.string(),
      label: z.string(),
      state: laneState,
      mcp: z.boolean(),
    }),
  ),
});

export const apertureSaveSchema = z.strictObject({ gateway: apertureGatewaySchema.nullable() });
