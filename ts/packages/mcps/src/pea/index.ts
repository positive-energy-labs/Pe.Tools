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
  peRead,
  peaHostBaseUrl,
} from "./capability-tools.ts";
import { resolveDocumentScope } from "../shared/admission.ts";
import { browserTools } from "./browser-tools.ts";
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

/**
 * The project home of an open document, as the host resolves it from the document's pointer.
 * SHIM: borrows the host's settings-tiers read (the owner accepted the reuse, 2026-11-30) for its
 * project-tier `home`. No setting owner exists for document parses, and borrowing a real owner
 * would read files this caller does not need, so it names `read-document`, a
 * settings file that never exists: the read costs one missing-file probe per home. Replace it
 * with a host homes read (`targetHomes` behind a local op) when a second caller needs a document's
 * homes, or when those probes show up on a slow shared drive.
 */
export async function documentProjectHome(
  documentKey: string,
  hostBaseUrl = peaHostBaseUrl(),
): Promise<string | null> {
  const scope = await resolveDocumentScope(documentKey, { hostBaseUrl });
  const { tiers } = await new HostRpcCaller({ hostBaseUrl, ...scope }).call("settings.tiers.read", {
    owner: "read-document",
  });
  return tiers.find((tier) => tier.tier === "project")?.home ?? null;
}

const readDocument = createReadDocumentTool((documentKey) => documentProjectHome(documentKey));

/**
 * Pea's product surface: three capability doors over ONE catalog (`pe_find` ranks it, `pe_read`
 * runs rows that do not mutate, `pe_do` runs the main act), and the media
 * and docs helpers that do not fit a JSON row. Session lifecycle is in the catalog like everything
 * else. Writes cross the host grant check (ADR 0017); lifecycle checks cover the affected documents.
 * Document calls require an explicit key. Writes follow the user's access setting (ADR 0021).
 */
export const peaProductTools = {
  ...browserTools,
  [peFind.id]: peFind,
  [peRead.id]: peRead,
  [peDo.id]: peDo,
  [pePageAppend.id]: pePageAppend,
  [peFeedback.id]: peFeedback,
  [captureView.id]: captureView,
  [readImage.id]: readImage,
  [readDocument.id]: readDocument,
  [diagram.id]: diagram,
  [revitDocsSearch.id]: revitDocsSearch,
  [revitDocsFetch.id]: revitDocsFetch,
};
