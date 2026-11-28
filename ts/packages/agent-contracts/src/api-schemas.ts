export * from "./activity.ts";
export * from "./command.ts";
export * from "./route-state.ts";
export { workStepRequestSchema } from "./work-timeline.ts";
export * from "./route-address.ts";
export * from "./route-view.ts";
export {
  FAMILIES_DEFAULT_QUERY,
  SETTINGS_SECTIONS,
  SPACE_LAYERS,
  spaceElementKey,
} from "./routes/index.ts";
export { type PicturePage } from "./routes/picture.ts";
export type { History } from "./route-field.ts";
export * from "./page-keys.ts";
export * from "./route-doc.ts";
export * from "./reading.ts";
export * from "./machine.ts";
export * from "./discovery-machine.ts";
export * from "./draft.ts";
export * from "./pointers.ts";
export * from "./family.ts";
export * from "./grounded-doc.ts";
export * from "./families.ts";
export * from "./parameter-links.ts";
export * from "./settings.ts";
export * from "./schedule-actions.ts";
export * from "./schedule-grid-data.ts";
export * from "./world.ts";
export * from "./target.ts";
export * from "./caller.ts";
export * from "./run-registry.ts";
export * from "./guards.ts";
export * from "./principal.ts";
export * from "./instances.ts";
export * from "./capability.ts";
export * from "./contribution.ts";
export * from "./mention.ts";

export * from "./semantic-actions.ts";

export * from "./action-receipts.ts";
export * from "./receipts.ts";

export * from "./family-actions.ts";

export * from "./seed.ts";

export * from "./diagram.ts";

export * from "./thread-work.ts";
export * from "./turn-element-names.ts";
export * from "./host-log.ts";

export * from "./capture.ts";

export * from "./sdk-session.ts";
export * from "./navigation.ts";
export * from "./route-directory.ts";
export * from "./plugin.ts";
export * from "./plugin-runtime.ts";

export * from "./thread-export.ts";
export * from "./list-search.ts";
export * from "./scene-view.ts";
export { threadSearchDefault } from "./routes/shared.ts";
export * from "./route-graph.ts";

import { z } from "zod";
import { nativeResponseDefinitionSchema } from "@pe/host-contracts/decoders";
import type { RevitMatrixLoadedFamilies } from "@pe/host-contracts/generated";
import { familiesObservationSchema } from "./families.ts";
export const familyRecordSchema =
  nativeResponseDefinitionSchema<RevitMatrixLoadedFamilies.Res.FamilySnapshotRecord>(
    "revit.matrix.loaded-families",
    "FamilySnapshotRecord",
  );
export const familiesPartsSchema = z.object({
  reading: familiesObservationSchema,
  records: z.array(z.string()).nullable(),
});

export { valueReadRequest, valueReadResponse } from "./value.ts";

export { blobRefSchema, blobUploadSchema } from "./blob-ref.ts";
export { placesFileSchema } from "./places.ts";

// The HTTP door table uses Zod. Keep these adapters over the session schemas.
import { Schema } from "effect";
import { effectDecoder } from "@pe/host-contracts/decoders";
import {
  CancelInput,
  CancelOutcome,
  EditQueuedInput,
  ForkInput,
  ForkOutcome,
  OrganizeInput,
  OrganizeOutcome,
  PromoteQueuedInput,
  QueueOutcome,
  SendInput,
  SendOutcome,
  SetModelInput,
  SetModelOutcome,
  StageAssetInput,
  StageAssetOutcome,
} from "./pea-session.ts";
export const sessionSendInput = z.custom<typeof SendInput.Type>(Schema.is(SendInput));
export const sessionCancelInput = z.custom<typeof CancelInput.Type>(Schema.is(CancelInput));
export const sessionForkInput = z.custom<typeof ForkInput.Type>(Schema.is(ForkInput));
export const sessionSendOutcome = z.custom<typeof SendOutcome.Type>(Schema.is(SendOutcome));
export const sessionCancelOutcome = z.custom<typeof CancelOutcome.Type>(Schema.is(CancelOutcome));
export const sessionForkOutcome = z.custom<typeof ForkOutcome.Type>(Schema.is(ForkOutcome));
export const sessionSetModelInput = z.custom<typeof SetModelInput.Type>(Schema.is(SetModelInput));
export const sessionSetModelOutcome = z.custom<typeof SetModelOutcome.Type>(
  Schema.is(SetModelOutcome),
);
export const sessionEditQueuedInput = z.custom<typeof EditQueuedInput.Type>(
  Schema.is(EditQueuedInput),
);
export const sessionPromoteQueuedInput = z.custom<typeof PromoteQueuedInput.Type>(
  Schema.is(PromoteQueuedInput),
);
export const sessionQueueOutcome = z.custom<typeof QueueOutcome.Type>(Schema.is(QueueOutcome));
export const sessionOrganizeInput = effectDecoder(Schema.toEncoded(OrganizeInput));
export const sessionOrganizeOutcome = effectDecoder(OrganizeOutcome);
export const StageAssetJson = StageAssetInput.mapFields((fields) => ({
  ...fields,
  bytes: Schema.Uint8ArrayFromBase64,
}));
export const sessionStageAssetInput = z.custom<typeof StageAssetJson.Encoded>(
  Schema.is(Schema.toEncoded(StageAssetJson)),
);
export const sessionStageAssetOutcome = z.custom<typeof StageAssetOutcome.Type>(
  Schema.is(StageAssetOutcome),
);
import {
  agentSettingsActSchema as agentSettingsAct,
  agentSettingsSnapshotSchema as agentSettingsSnapshot,
} from "./agent-settings.ts";

// The Pe HTTP client table still takes Zod validators. The settings contract owns the schemas.
export const agentSettingsActSchema = z.custom<typeof agentSettingsAct.Type>(
  Schema.is(agentSettingsAct),
);
export const agentSettingsSnapshotSchema = z.custom<typeof agentSettingsSnapshot.Type>(
  Schema.is(agentSettingsSnapshot),
);
export { threadExportSchema } from "./thread-export.ts";

export { documentActTargetSchema } from "./document-key.ts";
