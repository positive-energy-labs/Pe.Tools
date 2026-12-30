import { z } from "zod";
export * from "@positive-energy/revit-client/protocol";
export * from "@positive-energy/revit-client/operator-protocol";
export * from "@positive-energy/revit-client/outcome";

const UpdateProgressPhaseValues = [
  "checking",
  "downloading",
  "verifying",
  "waiting-pid",
  "checking-blockers",
  "installing",
  "relaunching",
  "succeeded",
  "failed",
] as const;
export type UpdateProgressPhase = (typeof UpdateProgressPhaseValues)[number];
export const UpdateProgressPhaseSchema: z.ZodType<UpdateProgressPhase> =
  z.enum(UpdateProgressPhaseValues);
