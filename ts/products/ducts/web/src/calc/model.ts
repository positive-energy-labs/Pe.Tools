import {
  subjectCode,
  uniqueIdSchema,
  type SubjectRefCode,
} from "@pe/host-contracts/agent/subject-ref";

export const stableFanKey = (fan: { uniqueId: string; portIndex: number }): SubjectRefCode =>
  subjectCode({
    keyKind: "UniqueId",
    key: uniqueIdSchema.parse(fan.uniqueId),
    sub: { port: fan.portIndex },
  });
