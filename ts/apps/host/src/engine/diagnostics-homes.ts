import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { stateKind, writeState } from "@pe/host-contracts/kinds";
import { firmHome } from "@pe/host-contracts/product-paths";
import { z } from "zod";
import { hostOwnership, hostState } from "../host-ownership.ts";

const manifestKind = stateKind({
  place: () => "Diagnostics homes",
  segments: () => ["diagnostics-homes.json"],
  schema: z.object({
    schemaVersion: z.literal(1),
    firm: z.string().nullable(),
    codex: z.array(z.string()),
    claude: z.array(z.string()),
    claudeConfigFiles: z.array(z.string()),
  }),
});
let lastManifest: z.infer<typeof manifestKind.schema> | undefined;

function writeManifest(manifest: NonNullable<typeof lastManifest>) {
  if (JSON.stringify(lastManifest) === JSON.stringify(manifest)) return;
  writeState(manifestKind.in(hostState()), JSON.stringify(manifest));
  lastManifest = manifest;
}

export function refreshDiagnosticFirmHome() {
  if (!lastManifest) return;
  try {
    writeManifest({ ...lastManifest, firm: firmHome().root });
  } catch {
    console.warn("Could not refresh the diagnostics firm home.");
  }
}

type ProviderHomeInput = {
  readonly driver?: unknown;
  readonly config?: unknown;
  readonly environment?: unknown;
};

function explicitHome(provider: ProviderHomeInput, variable: string): string | undefined {
  const config = provider.config as { readonly homePath?: unknown } | undefined;
  const configured = typeof config?.homePath === "string" ? config.homePath.trim() : "";
  const entries: unknown[] = Array.isArray(provider.environment) ? provider.environment : [];
  let inherited = "";
  for (const entry of entries) {
    const row = entry as { readonly name?: unknown; readonly value?: unknown } | null;
    if (
      typeof row?.name === "string" &&
      row.name.toUpperCase() === variable &&
      typeof row.value === "string"
    )
      inherited = row.value.trim();
  }
  const home = configured || inherited;
  if (!home) return undefined;
  if (home === "~") return homedir();
  if (home.startsWith("~/") || home.startsWith("~\\")) return resolve(homedir(), home.slice(2));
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
        const home = explicitHome(provider, "CODEX_HOME");
        if (home) codex.add(home);
      } else if (provider.driver === "claudeAgent") {
        const home = explicitHome(provider, "CLAUDE_CONFIG_DIR");
        if (home) claude.add(home);
      }
    }
    // Pea uses Codex's existing mode, so there is no T3-managed Codex shadow to discover.
    const claudeConfigFiles = [join(user, ".claude.json")];
    for (const root of [process.env.ProgramData, process.env.ProgramFiles]) {
      if (root) claudeConfigFiles.push(join(root, "ClaudeCode", "managed-settings.json"));
    }
    writeManifest({
      schemaVersion: 1,
      firm: lastManifest ? lastManifest.firm : firmHome().root,
      codex: [...codex],
      claude: [...claude],
      claudeConfigFiles,
    });
  } catch {
    // An unavailable diagnostics export must not prevent the host from starting.
    console.warn("Could not record diagnostics homes.");
  }
}
