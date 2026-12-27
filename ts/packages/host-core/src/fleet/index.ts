import { Layer } from "effect";
import { revitFleetLayer } from "./revit-fleet.ts";
import { revitReadLayer } from "./revit-read.ts";

export {
  RevitFleet,
  RevitRead,
  type Attempt,
  type Dispatched,
  type FleetDocument,
  type FleetEvent,
  type FleetRoster,
} from "../services.ts";
export {
  projectHomeKey,
  RevitFleetLimits,
  revitFleetLayer,
  type RevitFleetLimitsConfig,
} from "./revit-fleet.ts";
export { documentFreshnessVersion, revitReadLayer, sessionFreshnessVersion } from "./revit-read.ts";
export {
  PE_TOOLS_PRODUCT_ID,
  SDK_OP_BODY_LIMIT,
  buildExpectedFence,
  buildOpRequestEnvelope,
  classifyOpEnvelope,
  decodeDocumentActTarget,
  decodeLineagePayload,
  encodeOpEnvelopeBytes,
  isUnknownRequestEnvelope,
  projectBindingSchema,
  trackedDocumentToFleet,
  utf8ByteLength,
  type ClassifiedWireReply,
} from "./wire.ts";

export const fleetLayer = revitReadLayer.pipe(Layer.provideMerge(revitFleetLayer));
