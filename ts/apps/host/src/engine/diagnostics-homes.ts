import { homedir } from "node:os";
import { statSync } from "node:fs";
import { join, resolve, win32 } from "node:path";
import { stateKind, updateState } from "@pe/host-contracts/kinds";
import { firmHome } from "@pe/host-contracts/product-paths";
import { z } from "zod";
import { hostOwnership, hostState } from "../host-ownership.ts";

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

function writeManifest(manifest: NonNullable<typeof lastManifest>) {
  if (JSON.stringify(lastManifest) === JSON.stringify(manifest)) return;
  updateState(manifestKind.in(hostState()), () => manifest);
  lastManifest = manifest;
}

export function refreshDiagnosticFirmHome() {
  if (!lastManifest) return;
  try {
    writeManifest({ ...lastManifest, firm: location(firmHome().root) });
  } catch {
    console.warn("Could not refresh the diagnostics firm home.");
  }
}

type ProviderHomeInput = {
  readonly driver?: unknown;
  readonly config?: unknown;
  readonly environment?: unknown;
};

const providerConfig = z.object({ homePath: z.string() });
const providerEnvironmentEntry = z.object({ name: z.string(), value: z.string() });

function explicitHome(
  provider: ProviderHomeInput,
  variable: string,
  user: string,
): string | undefined {
  const configured = providerConfig.safeParse(provider.config).data?.homePath.trim() ?? "";
  const entries: unknown[] = Array.isArray(provider.environment) ? provider.environment : [];
  let inherited = "";
  for (const entry of entries) {
    const row = providerEnvironmentEntry.safeParse(entry).data;
    if (row?.name.toUpperCase() === variable) inherited = row.value.trim();
  }
  const home = configured || inherited;
  if (!home) return undefined;
  if (home === "~") return user;
  if (home.startsWith("~/") || home.startsWith("~\\")) return resolve(user, home.slice(2));
  return resolve(home);
}

export function publishDiagnosticHomes(
  peCodex: string,
  peClaude: string,
  isolated: { readonly codex: string; readonly claude: string },
  providers: Readonly<Record<string, ProviderHomeInput>> = {},
) {
  if (hostOwnership.lane !== "installed") return;
  try {
    const user = homedir();
    const codex = new Set([peCodex, isolated.codex, join(user, ".codex")]);
    const claude = new Set([peClaude, isolated.claude, join(user, ".claude")]);
    for (const provider of Object.values(providers)) {
      if (provider.driver === "codex") {
        const home = explicitHome(provider, "CODEX_HOME", user);
        if (home) codex.add(home);
      } else if (provider.driver === "claudeAgent") {
        const home = explicitHome(provider, "CLAUDE_CONFIG_DIR", user);
        if (home) claude.add(home);
      }
    }
    // Pea uses Codex's existing mode, so there is no T3-managed Codex shadow to discover.
    const claudeConfigFiles = [join(user, ".claude.json")];
    for (const root of [process.env.ProgramData, process.env.ProgramFiles]) {
      if (root) claudeConfigFiles.push(join(root, "ClaudeCode", "managed-settings.json"));
    }
    writeManifest({
      schemaVersion: 2,
      firm: lastManifest ? location(lastManifest.firm.path) : location(firmHome().root),
      codex: [...codex].map(location),
      claude: [...claude].map(location),
      claudeConfigFiles: claudeConfigFiles.map(location),
    });
  } catch {
    // An unavailable diagnostics export must not prevent the host from starting.
    console.warn("Could not record diagnostics homes.");
  }
}
