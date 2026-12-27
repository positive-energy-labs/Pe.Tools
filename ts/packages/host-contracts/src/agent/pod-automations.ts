import { z } from "zod";

export const automationScopeSchema = z.enum(["user", "project", "firm"]);
export type AutomationScope = z.infer<typeof automationScopeSchema>;

export const runnerScopeSchema = z.enum(["project", "firm"]);
export type RunnerScope = z.infer<typeof runnerScopeSchema>;

export const automationEventSchema = z.enum([
  "wake",
  "tray.idle",
  "revit.sync",
  "home.changed",
  "webhook",
]);
export type AutomationEvent = z.infer<typeof automationEventSchema>;

export const automationAtSchema = z.strictObject({
  time: z.string().regex(/^([01]?\d|2[0-3]):[0-5]\d$/),
  weekdays: z.array(z.int().min(0).max(6)).min(1).max(7).optional(),
  catchUp: z.boolean().optional(),
});
export type AutomationAt = z.infer<typeof automationAtSchema>;

export const peaRunModeSchema = z.enum(["new_thread", "fresh_session", "continue"]);
export type PeaRunMode = z.infer<typeof peaRunModeSchema>;

export const peaRunRequestSchema = z.strictObject({
  prompt: z.string().trim().min(1).max(32_000),
  title: z.string().trim().min(1).max(200).optional(),
  threadKey: z.string().trim().min(1).max(200).optional(),
  threadMode: peaRunModeSchema.optional(),
  modelSelection: z.unknown().optional(),
});
export type PeaRunRequest = z.infer<typeof peaRunRequestSchema>;

export const peaRunResultSchema = z.strictObject({
  threadId: z.string().min(1),
  reused: z.boolean(),
});
export type PeaRunResult = z.infer<typeof peaRunResultSchema>;

export const automationRunStatusSchema = z.enum(["never", "running", "succeeded", "failed"]);
export type AutomationRunStatus = z.infer<typeof automationRunStatusSchema>;

export const automationItemSchema = z.strictObject({
  id: z.string().min(1),
  podId: z.string().min(1),
  sourcePath: z.string().min(1),
  name: z.string().nullable(),
  scope: automationScopeSchema,
  everyMinutes: z.int().min(1).max(1440).optional(),
  at: automationAtSchema.optional(),
  on: z.array(automationEventSchema).optional(),
  enabled: z.boolean(),
  willAutoRun: z.boolean(),
  lastRunAt: z.int().nullable(),
  lastStatus: automationRunStatusSchema,
  lastError: z.string().nullable(),
  webhookPath: z.string().nullable(),
  hasWebhookToken: z.boolean(),
});
export type AutomationItem = z.infer<typeof automationItemSchema>;

export const automationsListSchema = z.strictObject({
  runnerScopes: z.array(runnerScopeSchema),
  automations: z.array(automationItemSchema),
});
export type AutomationsList = z.infer<typeof automationsListSchema>;

export const automationsConfigureRequestSchema = z.strictObject({
  runnerScopes: z.array(runnerScopeSchema).optional(),
  automation: z
    .strictObject({
      id: z.string().min(1),
      enabled: z.boolean().optional(),
      rotateWebhookToken: z.boolean().optional(),
    })
    .optional(),
});
export type AutomationsConfigureRequest = z.infer<typeof automationsConfigureRequestSchema>;

export const automationsConfigureResultSchema = z.strictObject({
  runnerScopes: z.array(runnerScopeSchema),
  webhookToken: z.string().optional(),
});
export type AutomationsConfigureResult = z.infer<typeof automationsConfigureResultSchema>;
