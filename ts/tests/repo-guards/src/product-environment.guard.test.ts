import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, test } from "vite-plus/test";

const root = fileURLToPath(new URL("../../../../", import.meta.url));
// Production only. Test-home isolation is a separate guard owned by wave I.
const testScripts = new Set([
  "tools/release-sandbox/Check.ps1",
  "tools/release-sandbox/CheckAutomatic.ps1",
  // Times a cold host in a throwaway product root, so it must build that root's env itself.
  "ts/apps/host/scripts/time-cold-start.ts",
]);
const files = execFileSync("git", ["ls-files", "--cached", "--others", "--exclude-standard"], {
  cwd: root,
  encoding: "utf8",
})
  .trim()
  .split(/\r?\n/)
  .filter(
    (file) =>
      (/^ts\/(apps|packages)\/[^/]+\/(src|scripts)\/.*\.[cm]?[jt]sx?$/.test(file) ||
        /^dotnet\/[^/]+\/.*\.(cs|ps1)$/.test(file) ||
        /^tools\/.*\.ps1$/.test(file)) &&
      !/(?:\.Tests\/|\/tests\/|\.(?:test|spec)\.)/i.test(file) &&
      !testScripts.has(file) &&
      // git ls-files still lists an unstaged deletion; census the candidate tree's files.
      existsSync(resolve(root, file)),
  );

// Match the root read, even if a later line constructs the path. Exceptions are exact lines,
// not whole-file exemptions: a second use in an otherwise permitted consumer must be reviewed.
const rootRead =
  /\b(?:LOCALAPPDATA|APPDATA|USERPROFILE)\b|SpecialFolder(?:\.|\]::)(?:LocalApplicationData|ApplicationData|UserProfile|MyDocuments)|\b(?:homedir|tmpdir|GetTempPath|GetTempFileName)\s*\(/;
const shellRootRead =
  /(?:\benv(?:\.|\[\s*["'])|\$env:|GetEnvironmentVariable\s*\(\s*["'])(?:LOCALAPPDATA|APPDATA|USERPROFILE|TEMP|TMP)\b|GetFolderPath\s*\(\s*["'](?:LocalApplicationData|ApplicationData|UserProfile|MyDocuments)\b/i;
const resolvers = new Set([
  "ts/packages/host-contracts/src/node/product-paths.ts",
  "ts/packages/host-contracts/src/node/service-identity.ts",
  "ts/packages/host-internal/src/target-homes.ts",
  "dotnet/Pe.Shared.Product/ProductPathing.cs",
  "tools/product-paths.ps1",
]);
const allowed: Record<string, { line: string; reason: string }[]> = {
  "ts/packages/browser/src/platform.ts": [
    {
      line: 'process.env.LOCALAPPDATA ?? join(homedir(), "AppData", "Local"),',
      reason: "Locates Chrome-owned profile data; Pe.Tools browser sessions use productRoot.",
    },
    {
      line: '? join(homedir(), "Library", "Application Support", "Google", "Chrome")',
      reason: "Locates Chrome-owned macOS profile data, not product storage.",
    },
    {
      line: ': join(process.env.XDG_CONFIG_HOME ?? join(homedir(), ".config"), "google-chrome");',
      reason: "Locates Chrome-owned Linux profile data, not product storage.",
    },
  ],
  "ts/apps/host/src/desktop-config.ts": [
    {
      line: "export const osLocalAppDataRoot = (): string | null => process.env.LOCALAPPDATA?.trim() || null;",
      reason: "Locates SDK-owned Revit session receipts for desktop discovery.",
    },
  ],
  "ts/packages/mcps/src/shared/read-image.ts": [
    {
      line: "? path.join(os.homedir(), requested.slice(2))",
      reason: "Expands a user-supplied image address, not product storage.",
    },
  ],
  "dotnet/Pe.Host.Tray/WebViewRuntimeResolver.cs": [
    {
      line: "Environment.SpecialFolder.LocalApplicationData,",
      reason: "Locates Microsoft's per-user EdgeWebView runtime for read-only version discovery.",
    },
  ],
  "dotnet/Pe.Host.Tray/PwaLauncher.cs": [
    {
      line: 'internal static string StandardProfileRoot => Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), "Microsoft", "Edge", "User Data");',
      reason: "Edge owns its standard profile; Pe.Tools app profiles use ProductRuntimeLayout.",
    },
  ],
  "dotnet/Pe.Revit.Scripting/References/ScriptReferenceResolver.cs": [
    {
      line: "Environment.GetFolderPath(Environment.SpecialFolder.UserProfile),",
      reason: "Reads the NuGet package cache.",
    },
  ],
  "dotnet/Pe.Revit.Global/Ui/ShortcutsService.cs": [
    {
      line: "var appData = Environment.GetFolderPath(Environment.SpecialFolder.ApplicationData);",
      reason: "Reads Autodesk Revit KeyboardShortcuts.xml.",
    },
  ],
  "dotnet/Pe.Revit.Global/Services/Host/RevitJournalOps.cs": [
    {
      line: '"Revit normally records a journal under %LOCALAPPDATA%\\\\Autodesk\\\\Revit\\\\<version>\\\\Journals; check the session.")]);',
      reason: "Diagnostic describing Autodesk-owned journals, no path construction.",
    },
  ],
  "tools/dotnet-sandbox-safe.ps1": [
    {
      line: "$userProfile = [Environment]::GetEnvironmentVariable('USERPROFILE', 'Process')",
      reason: "Repairs missing OS environment for MSBuild/NuGet; no product data.",
    },
    {
      line: "$userProfile = [Environment]::GetFolderPath([Environment+SpecialFolder]::UserProfile)",
      reason: "Repairs missing OS environment for MSBuild/NuGet; no product data.",
    },
    { line: "Set-EnvIfMissing 'USERPROFILE' $userProfile", reason: "Repairs the OS environment." },
    {
      line: "Set-EnvIfMissing 'APPDATA' (Join-Path $userProfile 'AppData\\Roaming')",
      reason: "Repairs the OS environment.",
    },
    {
      line: "Set-EnvIfMissing 'LOCALAPPDATA' (Join-Path $userProfile 'AppData\\Local')",
      reason: "Repairs the OS environment.",
    },
  ],
  "tools/release-sandbox/Collect.ps1": [
    {
      line: "[string]$LocalAppDataRoot = $env:LOCALAPPDATA,",
      reason:
        "Sandbox guest evidence collector; copies the installed product's files out, writes none.",
    },
  ],
  "tools/release-sandbox/Automatic.ps1": [
    {
      line: "$planDirectory=Join-Path $env:LOCALAPPDATA 'Pe.Revit.Sdk\\sessions\\updates'",
      reason: "SDK-owned update registry.",
    },
    {
      line: "$directory=Join-Path $env:LOCALAPPDATA 'Pe.Revit.Sdk\\sessions\\receipts\\_update'",
      reason: "SDK-owned update receipts.",
    },
  ],
  "tools/release-sandbox/StagedUpdate.ps1": [
    {
      line: "$scratch = New-Item -ItemType Directory -Path (Join-Path $env:TEMP ('PeStaged-' + [guid]::NewGuid()))",
      reason:
        "Disposable Sandbox asset server runs from OS temp so Windows Installer can replace the installed Node binary.",
    },
    {
      line: "$planDirectory = Join-Path $env:LOCALAPPDATA 'Pe.Revit.Sdk\\sessions\\updates'",
      reason:
        "Sandbox fixture stages its plan in the installed SDK's registry, outside Pe.Tools-owned storage.",
    },
  ],
  "tools/release-sandbox/Guest.ps1": [
    {
      line: "$localMsi=Join-Path $env:TEMP ([IO.Path]::GetFileName($SourceMsi))",
      reason: "Stages the verified MSI on the disposable guest disk for Windows Installer.",
    },
    {
      line: "$localLog=Join-Path $env:TEMP $LogName",
      reason: "Windows Installer writes its verbose log locally before the guest exports evidence.",
    },
    {
      line: "$work=Join-Path $env:TEMP ('Pe.Revit.Sdk\\update\\'+$requestId);Copy-Item $work \"$run\\sdk-work\" -Recurse",
      reason: "Collects SDK-owned update work as release evidence.",
    },
    {
      line: "$root=Join-Path $env:LOCALAPPDATA 'Positive Energy\\Pe.Tools';$manifest=Join-Path $root 'product.payloads.json';$cli=Join-Path $root 'shims\\pe-revit.exe'",
      reason:
        "Windows Sandbox MSI acceptance locates the real installed binary, not an override home.",
    },
  ],
  "tools/release-sandbox/VcRuntime.ps1": [
    {
      line: "$path = Join-Path $env:USERPROFILE 'WindowsSandbox\\InstallerTests\\Input\\VcRuntime\\vc_redist.x64.exe'",
      reason: "Reads the release gate's host-staged pinned VC++ installer, not product storage.",
    },
  ],
  "tools/release-sandbox/ReadInstalledMcp.ps1": [
    {
      line: "if ($env:USERNAME -ne 'WDAGUtilityAccount' -or $Output -notlike 'C:\\GateEvidence\\*' -or $InstallRoot -ne (Join-Path $env:LOCALAPPDATA 'Positive Energy\\Pe.Tools')) { throw 'Canonical owned Sandbox install and evidence only.' }",
      reason: "Refuses anything except the actual MSI root in an owned Windows Sandbox guest.",
    },
  ],
  "tools/crossing-kit.ps1": [
    {
      line: "$installRoot = Join-Path ([Environment]::GetFolderPath('LocalApplicationData')) 'Positive Energy\\Pe.Tools'",
      reason:
        "The installed-lane crossing kit names the MSI/SDK install root it just installed; never a checkout.",
    },
  ],
  "tools/diagnostics/pe-update-diagnostics/tools/Export-Update.ps1": [
    {
      line: "$root = Join-Path $env:LOCALAPPDATA 'Pe.Revit.Sdk\\sessions\\receipts\\_update'",
      reason:
        "Standalone support export reads the installed updater receipts even when Pe cannot start.",
    },
    {
      line: "$manifest = Join-Path $env:LOCALAPPDATA 'Positive Energy\\Pe.Tools\\product.payloads.json'",
      reason: "Standalone support export identifies the installed release without a running host.",
    },
  ],
  "tools/diagnostics/Export-PeDiagnostics.ps1": [
    {
      line: "$local = $env:LOCALAPPDATA",
      reason: "Reads the canonical installed product and SDK receipts for support evidence.",
    },
    {
      line: "$user = $env:USERPROFILE",
      reason: "Locates provider-owned redaction inputs and the user's default export destination.",
    },
    {
      line: "$temp = $env:TEMP",
      reason:
        "Stages the support archive in user temp even when the installed product is read-only.",
    },
  ],
  "dotnet/Pe.App/AppCore.cs": [
    {
      line: 'File.WriteAllText(Path.Combine(Path.GetTempPath(), "Pe.Tools-startup-fault.txt"),',
      reason:
        "Startup fault sink: ownership failed before any product root exists, so support reads OS temp.",
    },
  ],
};

test("production product data uses the one environment resolver, including scratch", () => {
  const violations: string[] = [];
  for (const file of files) {
    if (resolvers.has(file)) continue;
    const source = readFileSync(resolve(root, file), "utf8")
      .replace(/\/\*[\s\S]*?\*\//g, (comment) => comment.replace(/[^\n]/g, " "))
      .replace(/<#[\s\S]*?#>/g, (comment) => comment.replace(/[^\n]/g, " "));
    source.split(/\r?\n/).forEach((line, index) => {
      const code = line.trim();
      if (/^(?:\/\/|#)/.test(code) || !(rootRead.test(code) || shellRootRead.test(code))) return;
      if (allowed[file]?.some((entry) => entry.line === code && entry.reason.length > 0)) return;
      violations.push(`${file}:${index + 1}: ${code}`);
    });
  }
  expect(
    violations,
    "Route Pe.Tools-owned data through productRoot/product-paths or ProductRuntimeLayout. Add only a reasoned non-product exception.",
  ).toEqual([]);
});
