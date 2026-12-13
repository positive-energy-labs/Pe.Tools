import { diagnosticSecrets } from "@pe/host-contracts/credential-read";
import {
  boundDiagnosticText,
  redactDiagnosticText,
} from "@pe/host-contracts/agent/diagnostic-redaction";
import { minimumKnownCredentialLength } from "@pe/host-contracts/credential-read";
import type { pageSeenCodes } from "../page-publication.ts";

import { Effect } from "effect";
import { stripVTControlCharacters } from "node:util";

function passesCredentialScreen(value: string, secrets: Iterable<string> = []): boolean {
  let decoded: string;
  try {
    decoded = decodeURIComponent(value);
  } catch {
    return false;
  }
  return (
    redactDiagnosticText(value) === value &&
    redactDiagnosticText(decoded) === decoded &&
    Array.from(secrets).every(
      (secret) => !secret || !decoded.toLowerCase().includes(secret.toLowerCase()),
    )
  );
}

/** The address safe to present to a person. Raw addresses stay inside routing and storage. */
function projectGatewayOrigin(raw: string, secrets: Iterable<string>): string {
  const url = URL.parse(raw);
  return url &&
    /^https?:$/.test(url.protocol) &&
    /^(?:[a-z0-9.-]+|\[[a-f0-9:]+\])$/i.test(url.hostname) &&
    passesCredentialScreen(url.hostname, secrets)
    ? url.origin
    : "other";
}

type PageDiagnostic = {
  stage: "published" | "opened" | "loaded" | "refused";
  page: string;
  surface?: "web" | "pwa" | "tray" | "revit-strip" | "revit-pane";
  code?: (typeof pageSeenCodes)[number] | "other";
};

const urlDetails = /\bhttps?:\/\/[^\s"'<>]+/gi;

export const engineDiagnostics = {
  event(event: "page", { stage, page, surface, code }: PageDiagnostic) {
    const secrets = [...diagnosticSecrets.current()]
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
          surface: project(surface),
          code: project(code),
        }),
    );
  },
};
