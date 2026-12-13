import { randomUUID } from "node:crypto";
import { appendFileSync, mkdirSync, readFileSync } from "node:fs";
import { redactDiagnosticLines } from "@pe/host-contracts/agent/diagnostic-redaction";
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

/**
 * Select the lane before reading keys. A dev host never uses an installed ingest key: its key is
 * the firm keys.json `posthog.api-key`, and with none (or no firm home) export is off. The
 * installed lane's key and host ship in its manifest and are never a firm setting. Nothing here
 * reads a person's own file: no home holds an analytics setting.
 */
export function analyticsConfig(lane: "dev" | "installed"): AnalyticsConfig | null {
  const root = runtimeRoot();
  const config =
    lane === "dev"
      ? undefined
      : (
          readJson(join(root, "product.payloads.json")) as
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

/**
 * This install's opaque id, from `state\install.json`. The file is machine state, so its class is
 * A rejected install id is reset before minting a new id.
 * It never yields a null id, so it cannot stop the host. Null only when the disk refuses the write.
 * ponytail: two processes that mint in the same instant each write, and the later rename wins;
 * both then read the file back, so they agree unless the reads straddle the second rename. Publish
 * by exclusive hard link if two hosts ever start on one fresh root together.
 */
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

/** Keep local stack evidence, including failures before the host's module graph can load. */
export function writeFatalEvidence(
  code: "process.uncaught" | "process.unhandled-rejection",
  error: unknown,
) {
  try {
    const path = join(runtimeRoot(), "logs");
    mkdirSync(path, { recursive: true });
    appendFileSync(
      join(path, "host-fatal.jsonl"),
      `${JSON.stringify({ at: new Date().toISOString(), code, error: redactDiagnosticLines(error instanceof Error ? (error.stack ?? error.message) : String(error)) })}\n`,
    );
  } catch {
    console.error("Host fatal local record failed", redactDiagnosticLines(String(error)));
  }
}
