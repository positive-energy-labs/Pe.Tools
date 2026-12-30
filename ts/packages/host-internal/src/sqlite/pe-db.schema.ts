import { hostFact } from "./schema-facts.ts";
import { subject, workEdit } from "./schema-work.ts";
import { command, opAttempt, run, runStep } from "./schema-journal.ts";
import { evidence } from "./schema-evidence.ts";
import { documentLineage } from "./schema-revit.ts";
import { homeWrite } from "./schema-homes.ts";
import { activity, kv, machine, notice, place, pointer } from "./schema-meta.ts";
import { geometryChunk, pendingGeometry } from "../../../host-core/src/space/geometry-schema.ts";

export { geometryChunk, pendingGeometry };

export { hostFact } from "./schema-facts.ts";
export { subject, workEdit } from "./schema-work.ts";
export {
  command,
  opAttempt,
  run,
  runStep,
  opAttemptStates,
  type OpAttemptState,
} from "./schema-journal.ts";
export {
  evidence,
  evidenceKinds,
  evidenceAccesses,
  type EvidenceKind,
  type EvidenceAccess,
} from "./schema-evidence.ts";
export { documentLineage } from "./schema-revit.ts";
export { homeWrite } from "./schema-homes.ts";
export { activity, kv, machine, notice, place, pointer } from "./schema-meta.ts";

export const peDbSchema = {
  geometryChunk,
  pendingGeometry,
  hostFact,
  subject,
  workEdit,
  command,
  opAttempt,
  run,
  runStep,
  evidence,
  documentLineage,
  homeWrite,
  kv,
  place,
  pointer,
  notice,
  activity,
  machine,
} as const;
