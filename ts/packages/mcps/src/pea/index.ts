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
// Keyed by each tool's own id, spelled out so the keys are known at compile time (a test holds
// each key to its tool's id): `peaToolLabels` must then name every one.
export const peaProductTools = {
  ...browserTools,
  pe_find: peFind,
  pe_read: peRead,
  pe_do: peDo,
  pe_page_append: pePageAppend,
  pe_feedback: peFeedback,
  capture_view: captureView,
  read_image: readImage,
  read_document: readDocument,
  diagram,
  revit_docs_search: revitDocsSearch,
  revit_docs_fetch: revitDocsFetch,
};

/** What a person reads for each of Pe's tools in a chat. A tool registered above without a
 *  label here does not compile. */
export const peaToolLabels: Readonly<Record<keyof typeof peaProductTools, string>> = {
  browser_open: "Open browser or PE Tools pane",
  browser_snapshot: "Read the browser page",
  browser_act: "Use the browser",
  browser_takeover: "Hand the browser to you",
  browser_resume: "Take the browser back",
  browser_close: "Close the browser",
  pe_find: "Find a capability",
  pe_read: "Read",
  pe_do: "Do",
  pe_page_append: "Add to a page",
  pe_feedback: "Report a tooling defect",
  capture_view: "Capture a view",
  read_image: "Look at an image",
  read_document: "Read a document",
  diagram: "Draw a diagram",
  revit_docs_search: "Search the Revit docs",
  revit_docs_fetch: "Read the Revit docs",
};
