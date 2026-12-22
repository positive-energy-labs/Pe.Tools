import {
  boundDiagnosticText,
  redactDiagnosticText,
} from "@pe/host-contracts/agent/diagnostic-redaction";
import { Effect } from "effect";
import type { pageSeenCodes } from "../page-publication.ts";

type PageDiagnostic = {
  stage: "published" | "opened" | "loaded" | "refused";
  page: string;
  surface?: "web" | "pwa" | "tray" | "revit-strip" | "revit-pane";
  code?: (typeof pageSeenCodes)[number] | "other";
};

// Publication and page.seen admit only canonical Page keys and closed status fields.
const project = (text?: string) =>
  text === undefined ? undefined : boundDiagnosticText(redactDiagnosticText(text), 300);

export function logPage({ stage, page, surface, code }: PageDiagnostic) {
  return Effect.logInfo(
    "Pea " +
      JSON.stringify({
        event: "page",
        stage,
        page: project(page),
        surface: project(surface),
        code: project(code),
      }),
  );
}
