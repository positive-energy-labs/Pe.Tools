import { statSync } from "node:fs";
import { win32 } from "node:path";
import { stateKind, updateState } from "@pe/host-contracts/node/kinds";
import { firmHome } from "@pe/host-contracts/node/product-paths";
import { z } from "zod";
import { resolveDesktopHostConfig, type DesktopHostConfigValue } from "../desktop-config.ts";

const locationSchema = z.discriminatedUnion("status", [
  z.object({ status: z.literal("present"), path: z.string() }),
  z.object({ status: z.literal("absent"), path: z.string().nullable() }),
]);
type Location = z.infer<typeof locationSchema>;

function location(path: string | null): Location {
  if (path === null) return { status: "absent", path };
  // Leave invalid paths for the exporter's manifest validation, without probing them here.
  if (
    process.platform === "win32" &&
    (!/^[A-Z]:[/\\]/i.test(path) || /^[A-Z]:[/\\]$/i.test(win32.normalize(path)))
  )
    return { status: "present", path };
  // Access errors are not proof of absence. The exporter must verify those paths itself.
  try {
    statSync(path);
  } catch (error) {
    if (
      error instanceof Error &&
      "code" in error &&
      (error.code === "ENOENT" || error.code === "ENOTDIR")
    )
      return { status: "absent", path };
  }
  return { status: "present", path };
}

const manifestKind = stateKind({
  place: () => "Diagnostics homes",
  segments: () => ["diagnostics-homes.json"],
  schema: z.object({
    schemaVersion: z.literal(2),
    firm: locationSchema,
    codex: z.array(locationSchema),
    claude: z.array(locationSchema),
    claudeConfigFiles: z.array(locationSchema),
  }),
});
let lastManifest: z.infer<typeof manifestKind.schema> | undefined;

function writeManifest(
  manifest: NonNullable<typeof lastManifest>,
  config: Pick<DesktopHostConfigValue, "stateTree"> = resolveDesktopHostConfig(),
) {
  if (JSON.stringify(lastManifest) === JSON.stringify(manifest)) return;
  updateState(manifestKind.in(config.stateTree()), () => manifest);
  lastManifest = manifest;
}

export function refreshDiagnosticFirmHome(config?: Pick<DesktopHostConfigValue, "stateTree">) {
  if (!lastManifest) return;
  try {
    writeManifest({ ...lastManifest, firm: location(firmHome().root) }, config);
  } catch {
    console.warn("Could not refresh the diagnostics firm home.");
  }
}
