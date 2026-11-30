import { HostRpcCaller } from "../shared/host-rpc-caller.js";
import { readImage } from "../shared/read-image.ts";
import { createReadDocumentTool } from "../shared/read-document.ts";
import { createCaptureViewTool } from "../shared/capture-view.ts";
import { diagram } from "../shared/diagram.ts";
import { revitDocsFetch, revitDocsSearch } from "../shared/revit-docs.ts";
import {
  peDo,
  peFeedback,
  peFind,
  pePageAppend,
  pePageBind,
  peRead,
  peaHostBaseUrl,
} from "./capability-tools.ts";
import { resolveDocumentScope } from "../shared/admission.ts";
export { peDo, peFind, peRead } from "./capability-tools.ts";
export {
  buildCapabilities,
  createCapabilityCatalogSource,
  type CapabilityCatalogSource,
} from "./capabilities.ts";
export { type RouteRegistration, createRouteRegistrations } from "./routes.ts";
export { PeaCliCommands } from "./PeaCliCommands.ts";
export {
  bundledPeaSkills,
  publishPeaSkills,
  resolvePeaProductHomePath,
  peaStandardSkillsRoot,
} from "./skills.ts";

const captureView = createCaptureViewTool(async (documentKey, session) => {
  const hostBaseUrl = peaHostBaseUrl();
  const scope = await resolveDocumentScope(documentKey, { hostBaseUrl, bridgeSessionId: session });
  return new HostRpcCaller({ hostBaseUrl, ...scope });
});

// ponytail: the host's tiers read is the one door that resolves a target document's homes; the
// owner names a settings file this caller never reads. A dedicated homes read replaces it if a
// second caller needs one.
const readDocument = createReadDocumentTool(async (documentKey) => {
  const hostBaseUrl = peaHostBaseUrl();
  const scope = await resolveDocumentScope(documentKey, { hostBaseUrl });
  const { tiers } = await new HostRpcCaller({ hostBaseUrl, ...scope }).call("settings.tiers.read", {
    owner: "read_document",
  });
  return tiers.find((tier) => tier.tier === "project")?.home ?? null;
});

/**
 * Pea's product surface: three capability doors over ONE catalog (`pe_find` ranks it, `pe_read`
 * runs rows that do not mutate, `pe_do` runs the main act), and the media
 * and docs helpers that do not fit a JSON row. Session lifecycle is in the catalog like everything
 * else. Writes cross the host grant check (ADR 0017); lifecycle checks cover the affected documents.
 * Document calls require an explicit key. Writes follow the user's access setting (ADR 0021).
 */
export const peaProductTools = {
  [peFind.id]: peFind,
  [peRead.id]: peRead,
  [peDo.id]: peDo,
  [pePageAppend.id]: pePageAppend,
  [pePageBind.id]: pePageBind,
  [peFeedback.id]: peFeedback,
  [captureView.id]: captureView,
  [readImage.id]: readImage,
  [readDocument.id]: readDocument,
  [diagram.id]: diagram,
  [revitDocsSearch.id]: revitDocsSearch,
  [revitDocsFetch.id]: revitDocsFetch,
};
