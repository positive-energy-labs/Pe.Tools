import { randomUUID } from "node:crypto";
import { appendFileSync, mkdirSync, readFileSync } from "node:fs";
import { redactDiagnosticText } from "@pe/host-contracts/agent/diagnostic-redaction";
import { productPathNames } from "@pe/host-contracts/contracts";
import { join } from "node:path";
import { z } from "zod";
import { resolveKey } from "@pe/host-contracts/node/shared-keys";
import { credentialRegistry, type Secret } from "@pe/host-contracts/credential-read";
import { read as readFile, stateKind, updateState } from "@pe/host-contracts/node/kinds";
import { stateTree } from "@pe/host-contracts/node/service-identity";
import { runtimeRoot } from "./runtime-owner.ts";

export interface AnalyticsConfig {
  apiKey: Secret;
  host: string;
}
export const ANALYTICS_PAYLOAD_BUDGET = 256 * 1024;

export function analyticsConfig(lane: "dev" | "installed"): AnalyticsConfig | null {
  const root = runtimeRoot();
  const config =
    lane === "dev"
      ? undefined
      : (
          readJson(join(root, productPathNames.installManifestFileName)) as
            | { telemetry?: { posthog?: { apiKey: string; host: string } } }
            | undefined
        )?.telemetry?.posthog;
  const installedKey = credentialRegistry.read("analytics:installed", () =>
    typeof config?.apiKey === "string" ? config.apiKey.trim() : undefined,
  );
  const key =
    lane === "dev"
      ? resolveKey(null, "posthog.api-key", stateTree(root))
      : installedKey
        ? { value: installedKey }
        : { refused: "no-key" as const };
  if ("refused" in key) return null;
  const host = typeof config?.host === "string" ? config.host : "https://us.i.posthog.com";
  try {
    if (new URL(host).protocol !== "https:") return null;
  } catch (error) {
    console.warn("ts/packages/runtime/src/analytics.ts: fallback after failure", error);
    return null;
  }
  return { apiKey: key.value, host: host.replace(/\/$/, "") };
}

function readJson(path: string): unknown {
  try {
    return JSON.parse(readFileSync(path, "utf8"));
  } catch (error) {
    console.warn("ts/packages/runtime/src/analytics.ts: fallback after failure", error);
    return undefined;
  }
}
const installFile = z.object({ installId: z.uuid() });
const installKind = stateKind({
  schema: installFile,
  place: () => "Install identity",
  segments: () => ["install.json"],
});

// TODO: 2026-12-21 Publish the install ID exclusively if hosts can start together on a fresh machine and observe different IDs.
export function readOrCreateInstallId(): string | null {
  try {
    const file = installKind.in(stateTree(runtimeRoot()));
    const read = () => readFile(file);
    const existing = read();
    if (existing.kind === "unavailable") return null;
    if (existing.kind === "ok") return existing.value.installId;
    const id = randomUUID();
    updateState(file, () => ({ installId: id }));
    const written = read();
    return written.kind === "ok" ? written.value.installId : id;
  } catch (error) {
    console.warn("ts/packages/runtime/src/analytics.ts: fallback after failure", error);
    return null;
  }
}

export function writeFatalEvidence(
  code: "process.uncaught" | "process.unhandled-rejection",
  error: unknown,
) {
  try {
    const path = join(runtimeRoot(), "logs");
    mkdirSync(path, { recursive: true });
    appendFileSync(
      join(path, "host-fatal.jsonl"),
      `${JSON.stringify({ at: new Date().toISOString(), code, error: redactDiagnosticText(error instanceof Error ? (error.stack ?? error.message) : String(error)) })}\n`,
    );
  } catch {
    console.error("Host fatal local record failed", redactDiagnosticText(String(error)));
  }
}
