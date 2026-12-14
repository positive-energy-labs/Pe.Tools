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
  SDK_OP_BODY_LIMIT,
  classifyWireReply,
  decodeDocumentActTarget,
  decodeOpFrame,
  decodeSseFrame,
  opWireFrameSchema,
  sdkEventsPath,
  sdkOpCancelPath,
  sdkOpPath,
  sseInventoryFrameSchema,
  utf8ByteLength,
  type ClassifiedWireReply,
  type OpWireFrame,
  type SseDocumentRow,
  type SseInventoryFrame,
} from "./wire.ts";

/** Combined `RevitFleet` + `RevitRead` Layer over `RevitTransport` and `BlobStore`. */
export const fleetLayer = revitReadLayer.pipe(Layer.provideMerge(revitFleetLayer));
