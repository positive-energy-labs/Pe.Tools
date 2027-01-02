import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, test } from "vite-plus/test";

const root = fileURLToPath(new URL("../../../../", import.meta.url));
const testScripts = new Set([
  "ts/apps/host/scripts/host-instance.ts",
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
      existsSync(resolve(root, file)),
  );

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
  "ts/packages/browser/src/discover.ts": [
    {
      line: 'return process.env.LOCALAPPDATA ?? join(homedir(), "AppData", "Local");',
      reason:
        "Locates Chrome/Edge daily profile data and per-user executables; Pe.Tools browser state uses runtimeRoot.",
    },
    {
      line: 'const support = join(homedir(), "Library", "Application Support");',
      reason: "Locates Chrome/Edge macOS profile data, not product storage.",
    },
    {
      line: 'const config = process.env.XDG_CONFIG_HOME ?? join(homedir(), ".config");',
      reason: "Locates Chrome/Edge Linux profile data, not product storage.",
    },
    {
      line: 'join(homedir(), ".cache", "ms-playwright"),',
      reason: "Locates Playwright's Linux Chromium binary cache, not product storage.",
    },
  ],
  "ts/apps/host/src/desktop-config.ts": [
    {
      line: "export const osLocalAppDataRoot = (): string | null => process.env.LOCALAPPDATA?.trim() || null;",
      reason:
        "Locates Bluebeam Revu Studio session data under %LOCALAPPDATA%\\Revu\\data\\Sessions, not Pe.Tools storage.",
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
  "dotnet/Pe.App.Generation/Ui/ShortcutsService.cs": [
    {
      line: "var appData = Environment.GetFolderPath(Environment.SpecialFolder.ApplicationData);",
      reason: "Reads Autodesk Revit KeyboardShortcuts.xml.",
    },
  ],
  "dotnet/Pe.App.Generation/Host/RevitJournalOps.cs": [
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
  "tools/crossing-kit.ps1": [
    {
      line: "$installRoot = Join-Path ([Environment]::GetFolderPath('LocalApplicationData')) 'Positive Energy\\Pe.Tools'",
      reason:
        "The installed-lane crossing kit names the MSI/SDK install root it just installed; never a checkout.",
    },
  ],
  "ts/apps/host/src/local/installed-app.ts": [
    {
      line: 'const appData = process.env.APPDATA?.trim() || join(homedir(), "AppData", "Roaming");',
      reason:
        "Locates Autodesk Revit's per-user Addins manifest directory (%APPDATA%\\Autodesk\\Revit\\Addins\\<year>), not Pe.Tools storage.",
    },
  ],
  "ts/apps/host/src/local/revit-transport.ts": [
    {
      line: 'const nugetRoot = process.env.NUGET_PACKAGES?.trim() || join(homedir(), ".nuget", "packages");',
      reason:
        "Reads the NuGet global package cache in dev mode to launch pe-sdk.dll directly instead of via dotnet tool run.",
    },
  ],
  "ts/apps/host/src/session-route.ts": [
    {
      line: '(process.platform === "win32" ? process.env.APPDATA : undefined);',
      reason:
        "Reads Autodesk Revit's per-user Revit.ini (%APPDATA%\\Autodesk\\Revit\\<year>\\Revit.ini) for recent documents, not Pe.Tools storage.",
    },
  ],
  "dotnet/Pe.App/PeToolsProduct.cs": [
    {
      line: 'File.WriteAllText(Path.Combine(Path.GetTempPath(), "Pe.Tools-startup-fault.txt"),',
      reason:
        "Startup fault sink: ownership failed before any product root exists, so support reads OS temp.",
    },
  ],
  "tools/publish-release.ps1": [
    {
      line: "$stage = Join-Path ([IO.Path]::GetTempPath()) \"pe-$([guid]::NewGuid().ToString('N').Substring(0, 8))\"",
      reason:
        "The publisher's own scratch copy of a release, deleted when it ends; not installed product storage.",
    },
  ],
  "tools/release-sandbox/Lifecycle.ps1": [
    {
      line: '$oldSdk = "$env:LOCALAPPDATA\\Pe.Revit.Sdk"',
      reason:
        "Cleans and inspects the pre-0.7.55 Pe.Revit.Sdk root during legacy upgrade proofs; not current product storage.",
    },
    {
      line: "$docsPe = Join-Path ([Environment]::GetFolderPath('MyDocuments')) 'Pe.Tools'",
      reason:
        "The installer proof reads a person's Documents independently of the product resolver it checks.",
    },
    {
      line: '$nugetPath = "$env:LOCALAPPDATA\\NuGet"',
      reason:
        "Tracks NuGet's OS cache folder created during the without-.NET probe so footprint comparison accounts for it.",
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
