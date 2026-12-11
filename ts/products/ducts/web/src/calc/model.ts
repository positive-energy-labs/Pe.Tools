import {
  subjectCode,
  uniqueIdSchema,
  type SubjectRefCode,
} from "@pe/host-contracts/agent/subject-ref";

/** Mark is a display label; a fan port is the SubjectRef `UniqueId:<unit>#port:<n>` (ADR 0035 rule 2). */
export const stableFanKey = (fan: { uniqueId: string; portIndex: number }): SubjectRefCode =>
  subjectCode({
    keyKind: "UniqueId",
    key: uniqueIdSchema.parse(fan.uniqueId),
    sub: { port: fan.portIndex },
  });
