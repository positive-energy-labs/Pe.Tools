import { stateLog } from "./kinds.ts";

import { outwardSendSchema } from "../outward-sends.ts";

export const outwardSendsKind = stateLog({
  place: () => "Outward sends",
  segments: () => ["outward-sends.jsonl"],
  schema: outwardSendSchema,
});
