import {
  currentDiagnosticSecrets,
  minimumKnownCredentialLength,
} from "@pe/host-contracts/credential-read";
import {
  boundDiagnosticText,
  redactDiagnosticText,
} from "@pe/host-contracts/agent/diagnostic-redaction";
import { projectGatewayOrigin } from "@pe/host-contracts/agent/gateway";
import type { pageSeenCodes } from "@pe/host-contracts/pe-api";
import { Effect } from "effect";
import { stripVTControlCharacters } from "node:util";

type PageDiagnostic = {
  stage: "published" | "opened" | "loaded" | "refused";
  page: string;
  capture?: string;
  surface?: "web" | "pwa" | "tray" | "revit-strip" | "revit-pane";
  code?: (typeof pageSeenCodes)[number] | "other";
};

const urlDetails = /\bhttps?:\/\/[^\s"'<>]+/gi;

export const engineDiagnostics = {
  event(event: "page", { stage, page, capture, surface, code }: PageDiagnostic) {
    const secrets = [...currentDiagnosticSecrets()]
      .filter((value) => value.length >= minimumKnownCredentialLength)
      .sort((a, b) => b.length - a.length);
    const project = (text: string | undefined) =>
      text === undefined
        ? undefined
        : boundDiagnosticText(
            redactDiagnosticText(
              stripVTControlCharacters(boundDiagnosticText(text)),
              secrets,
            ).replace(urlDetails, (url) => projectGatewayOrigin(url, secrets)),
            300,
          );
    return Effect.logInfo(
      "Pea " +
        JSON.stringify({
          event,
          stage,
          page: project(page),
          capture: project(capture),
          surface: project(surface),
          code: project(code),
        }),
    );
  },
};
