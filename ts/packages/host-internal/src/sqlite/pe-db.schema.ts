import { hostFact } from "./schema-facts.ts";
import { subject, workEdit } from "./schema-work.ts";
import { command, opAttempt } from "./schema-journal.ts";
import { documentLineage } from "./schema-revit.ts";
import { homeWrite } from "./schema-homes.ts";
import { kv } from "./schema-meta.ts";
import { geometryChunk, pendingGeometry } from "../../../host-core/src/space/geometry-schema.ts";

export { geometryChunk, pendingGeometry };

export { hostFact } from "./schema-facts.ts";
export { subject, workEdit } from "./schema-work.ts";
export { command, opAttempt, opAttemptStates, type OpAttemptState } from "./schema-journal.ts";
export { documentLineage } from "./schema-revit.ts";
export { homeWrite } from "./schema-homes.ts";
export { kv } from "./schema-meta.ts";

/** Authoritative tables and constraints for the host’s durable SQLite database. */
export const peDbSchema = {
  geometryChunk,
  pendingGeometry,
  hostFact,
  subject,
  workEdit,
  command,
  opAttempt,
  documentLineage,
  homeWrite,
  kv,
} as const;
