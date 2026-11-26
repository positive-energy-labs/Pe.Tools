import { z } from "zod";

const path = z.array(z.string().min(1)).min(1);
const scalar = z.union([z.string(), z.number(), z.boolean()]);
const instanceId = z.string().regex(/^[a-zA-Z][a-zA-Z0-9_-]{0,63}$/);
const field = z.object({
  path,
  type: z.enum(["string", "number", "boolean", "choice", "json"]),
  title: z.string(),
  description: z.string().nullable(),
  choices: z.array(z.object({ value: scalar, label: z.string() })),
  default: z.json(),
  secret: z.boolean(),
  driver: z.string().nullable(),
  hidden: z.boolean(),
  placeholder: z.string().optional(),
  multiline: z.boolean().optional(),
  visibleWhen: z.object({ field: z.string(), values: z.array(z.string()) }).optional(),
  omitWhenEmpty: z.boolean().optional(),
});
const driver = z.object({ driver: z.string(), label: z.string(), fields: z.array(field) });

export const agentSettingsSpecSchema = z.object({
  source: z.object({ tag: z.string(), commit: z.string() }),
  general: z.array(field),
  drivers: z.array(driver),
});
export type AgentSettingsField = z.infer<typeof field>;

const values = z.record(z.string(), z.json());
export const agentSettingsSnapshotSchema = z.object({
  spec: agentSettingsSpecSchema,
  values,
  instances: z.array(z.object({ id: instanceId, driver: z.string(), label: z.string(), values })),
});
export type AgentSettingsSnapshot = z.infer<typeof agentSettingsSnapshotSchema>;

export const agentSettingsActSchema = z.discriminatedUnion("kind", [
  z.strictObject({
    kind: z.literal("field"),
    path,
    value: z.json(),
    instanceId: instanceId.optional(),
  }),
  z.strictObject({ kind: z.literal("create-instance"), instanceId, driver: z.string() }),
  z.strictObject({ kind: z.literal("remove-instance"), instanceId }),
]);
export type AgentSettingsAct = z.infer<typeof agentSettingsActSchema>;
export type AgentSettingsValue = z.infer<typeof values>[string];
