import { HostRpcCaller } from "../shared/host-rpc-caller.ts";
import { readImage } from "../shared/read-image.ts";
import { createReadDocumentTool } from "../shared/read-document.ts";
import { createCaptureViewTool } from "../shared/capture-view.ts";
import { diagram } from "../shared/diagram.ts";
import { revitDocsFetch, revitDocsSearch } from "../shared/revit-docs.ts";
import { peDo, peFeedback, peFind, pePageAppend, peRead } from "./capability-tools.ts";
export { peDo, peFind, peRead } from "./capability-tools.ts";
export { PeaCliCommands, assertKnownCliOptions } from "./PeaCliCommands.ts";

const captureView = createCaptureViewTool(async (host, documentKey, session) => {
  return new HostRpcCaller({
    hostBaseUrl: host.baseUrl,
    documentKey,
    ...(session ? { bridgeSessionId: session } : {}),
  });
});

async function documentProjectHome(
  hostBaseUrl: string,
  documentKey: string,
): Promise<string | null> {
  const { tiers } = await new HostRpcCaller({ hostBaseUrl, documentKey }).call(
    "settings.tiers.read",
    {
      owner: "read-document",
    },
  );
  return tiers.find((tier) => tier.tier === "project")?.home ?? null;
}

const readDocument = createReadDocumentTool(
  (host) => (documentKey) => documentProjectHome(host.baseUrl, documentKey),
);

export const peaProductTools = {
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

export const peaToolLabels: Readonly<Record<keyof typeof peaProductTools, string>> = {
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
