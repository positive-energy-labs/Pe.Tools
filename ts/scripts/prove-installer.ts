import { spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, delimiter, dirname, join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { withReasons } from "./installer-records.ts";

const USAGE = `prove-installer <pack | lifecycle | revit | install | hold> [options]     On Windows; elsewhere it prints NEEDS and exits 5

  pack       Build the unsigned installer and collect it, its receipts and the SDK's proof scripts in a new folder.
  install    Build and replace exactly one registered Pe.Tools MSI with a dev-signed HEAD. Requires --throwaway-machine.
  hold       Hold the installed HEAD and a disposable Revit 2026 model for a remote agent for 25 minutes.
  lifecycle  Install, fail to update, update and uninstall that candidate in Windows Sandbox.
             A release also needs one pass with --smart-app-control.
  revit      Start real Revit on the candidate's files without installing them. Needs a trusted development
             certificate, and starts each year twice.

  --candidate DIR       lifecycle, revit: the folder that pack printed
                        pack: a new or empty folder (default .artifacts/installer-candidate/<time>)
  --output DIR          lifecycle: a new folder for the evidence
  --report FILE         lifecycle: read this load report instead of a made-up one. Only its hash and counts are kept
  --part NAME           lifecycle: only the phases of candidate, legacy or interrupted (default: all, one after another)
  --years 2025,2026     revit: which Revits to prove (default: every one installed here that the candidate supports)
  --smart-app-control   lifecycle: leave Smart App Control on in the Sandbox
  --throwaway-machine   install, lifecycle: install on THIS machine. Only for one that is deleted afterwards
  --expect-edits        hold: allow edits to the disposable model without failing the hold`;

const { positionals, values } = parseArgs({
  allowPositionals: true,
  options: {
    candidate: { type: "string" },
    output: { type: "string" },
    report: { type: "string" },
    part: { type: "string" },
    years: { type: "string" },
    "smart-app-control": { type: "boolean", default: false },
    "throwaway-machine": { type: "boolean", default: false },
    "expect-edits": { type: "boolean", default: false },
    help: { type: "boolean", default: false },
  },
});
const root = resolve(import.meta.dirname, "../..");
delete process.env.PSModulePath;
const stamp = new Date().toISOString().replace(/\D/g, "").slice(0, 14);

function need(ok: unknown, message: string): asserts ok {
  if (!ok) throw new Error(message);
}

const run = (command: string, args: readonly string[]) => {
  const { status, error } = spawnSync(command, args, { cwd: root, stdio: "inherit" });
  need(status === 0, `${command} ${args[0]} exited ${status ?? error}`);
};

const read = (command: string, args: readonly string[]) =>
  spawnSync(command, args, { cwd: root, encoding: "utf8", windowsHide: true });

const powershell = (script: string) => {
  const { status, stdout, stderr } = read("powershell.exe", ["-NoProfile", "-Command", script]);
  need(status === 0, `PowerShell failed: ${stderr}`);
  return stdout.split(/\r?\n/).filter(Boolean);
};

const json = (path: string) => JSON.parse(readFileSync(path, "utf8").replace(/^\uFEFF/, ""));

function readCandidate(directory = values.candidate): {
  folder: string;
  msi: string;
  version: string;
  sourceRevision: string;
} {
  need(directory, "Say which: --candidate, the folder that pack printed");
  const folder = resolve(directory);
  const quoted = folder.replaceAll("'", "''");
  const scripts = `${quoted}\\sdk-release-sandbox`;
  const [found] = powershell(
    `$ErrorActionPreference = 'Stop'; . '${scripts}\\Machine.ps1'; . '${scripts}\\Msi.ps1'; Read-Candidate '${quoted}' | ConvertTo-Json -Compress`,
  );
  return { ...JSON.parse(found!), folder };
}

function refuseReleased(version: string) {
  const { status, stdout, stderr } = read("git", [
    "ls-remote",
    "--tags",
    "https://github.com/positive-energy-labs/Pe.Tools",
    `refs/tags/v${version}`,
  ]);
  need(status === 0, `Could not read the released versions: ${stderr}`);
  need(!stdout, `v${version} is already released. Raise the version in product.payloads.json.`);
}

function pack(local = false) {
  const product = json(join(root, "product.payloads.json"));
  need(product.release.artifacts.includes("Msi"), "product.payloads.json releases no Msi to prove");
  if (!local) refuseReleased(product.version);
  const candidate = resolve(
    values.candidate ?? join(root, ".artifacts/installer-candidate", stamp),
  );
  process.env.PATH = [join(root, "ts/node_modules/.bin"), process.env.PATH].join(delimiter);
  run("dotnet", [
    ...["tool", "run", "pe-sdk", "--", "package", local ? "--dev-sign" : "--skip-signing"],
    ...["--repo-root", root, "--candidate", candidate],
  ]);
  console.log(`Candidate: ${candidate}`);
  return candidate;
}

function devCertThumbprint() {
  const [thumbprint] = powershell(String.raw`
    Get-ChildItem Cert:\CurrentUser\My -CodeSigningCert |
      Where-Object { $_.Subject -in 'CN=PeSdk Dev Code Signing','CN=Pe.Revit.Sdk Dev Code Signing' -and
        $_.HasPrivateKey -and $_.Verify() -and (Test-Path ("Cert:\CurrentUser\TrustedPublisher\" + $_.Thumbprint)) } |
      Sort-Object NotAfter -Descending | Select-Object -First 1 -ExpandProperty Thumbprint`);
  need(thumbprint && /^[a-f0-9]{40}$/i.test(thumbprint), "No trusted SDK development certificate");
  return thumbprint;
}

function install() {
  need(values["throwaway-machine"], "Replacing the installed product requires --throwaway-machine");
  const head = read("git", ["rev-parse", "HEAD"]).stdout.trim();
  run("dotnet", ["tool", "restore"]);
  run("cmd.exe", ["/d", "/c", "pnpm --dir ts install --frozen-lockfile --prefer-offline"]);
  process.env.PeCodeSignThumbprint = devCertThumbprint();
  const { folder, msi, sourceRevision, version } = readCandidate(pack(true));
  need(sourceRevision === head, `MSI built from ${sourceRevision}, expected ${head}`);
  const { msiUpgradeCode, product, vendor } = json(join(root, "product.payloads.json"));
  need(/^[a-f0-9-]{36}$/i.test(msiUpgradeCode), "Invalid MSI upgrade code");
  const [inventory] = powershell(String.raw`
    $ErrorActionPreference = 'Stop'
    $installer = New-Object -ComObject WindowsInstaller.Installer
    $codes = @($installer.GetType().InvokeMember('RelatedProducts','GetProperty',$null,$installer,@('{${msiUpgradeCode}}')) | ForEach-Object { "$_" })
    $entries = @(Get-ItemProperty 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Uninstall\*','HKLM:\Software\Microsoft\Windows\CurrentVersion\Uninstall\*' -ErrorAction SilentlyContinue |
      Where-Object { $_.PSChildName -in $codes -and $_.WindowsInstaller -eq 1 } |
      Select-Object PSChildName,PSPath,DisplayName,Publisher,DisplayVersion)
    @{ codes=$codes; entries=$entries } | ConvertTo-Json -Compress`);
  const { codes, entries } = JSON.parse(inventory!);
  const old = entries[0];
  need(
    codes.length === 1 &&
      entries.length === 1 &&
      old.DisplayName === product &&
      old.Publisher === vendor &&
      /^\{[a-f0-9-]{36}\}$/i.test(old.PSChildName),
    `Expected exactly one installed ${product} MSI with upgrade code ${msiUpgradeCode}. Found ${inventory}`,
  );
  console.log(`Removing ${JSON.stringify(old)}`);
  run("msiexec.exe", [
    "/x",
    old.PSChildName,
    "/qn",
    "/norestart",
    "/l*v",
    join(folder, "remove.log"),
  ]);
  run("msiexec.exe", ["/i", msi, "/qn", "/norestart", "/l*v", join(folder, "install.log")]);
  const scripts = folder.replaceAll("'", "''");
  const [service] = powershell(String.raw`
    $ErrorActionPreference = 'Stop'
    . '${scripts}\sdk-release-sandbox\Machine.ps1'
    $product = @{ serviceClaim = "$env:LOCALAPPDATA\Positive Energy\Pe.Tools\services\host.json"; statusEndpoint = '/host/status'; serviceTokenHeader = 'X-Pe-Service-Token' }
    $secrets = [Collections.Generic.HashSet[string]]::new()
    Format-Claim (Wait-Host '${version}') | ConvertTo-Json -Compress`);
  console.log(`Installed ${head} ${service}`);
}

function hold() {
  run("cmd.exe", ["/d", "/c", "pnpm --dir ts install --frozen-lockfile --prefer-offline"]);
  process.env.PE_INSTALLED_HOLD = "1";
  if (values["expect-edits"]) process.env.PE_HOLD_EXPECT_EDITS = "1";
  run("cmd.exe", ["/d", "/c", "pnpm --dir ts/tests/proofs exec vp test run hold.proof.ts"]);
}

function lifecycle() {
  const { folder: candidate, version } = readCandidate();
  refuseReleased(version);
  const output = resolve(values.output ?? join(root, ".artifacts/installer-proof", stamp));
  need(!existsSync(output), `${output} exists. Name a new folder for the evidence.`);
  need(!values.report || existsSync(values.report), "--report names no file");
  const scripts = join(root, "tools/release-sandbox");
  if (values["throwaway-machine"])
    return withReasons(output, () =>
      run("powershell.exe", [
        ...["-NoProfile", "-ExecutionPolicy", "Bypass", "-File", join(scripts, "Lifecycle.ps1")],
        ...["-Candidate", candidate, "-Output", output, "-ThrowawayMachine"],
        ...(values.report ? ["-LoadReport", resolve(values.report)] : []),
        ...(values.part ? ["-Part", values.part] : []),
      ]),
    );
  process.on("exit", () => rmSync(join(output, "input/report"), { force: true }));
  withReasons(join(output, "evidence"), () =>
    run("python", [
      join(candidate, "sdk-release-sandbox/sandbox.py"),
      ...["run", "--run-dir", output, "--no-sdk-harness"],
      ...["--copy", `${candidate}=candidate`, "--copy", `${scripts}=proof`],
      ...["--copy", `${join(root, "tools/publish-release.ps1")}=publish-release.ps1`],
      ...["--entry-script", "proof/Lifecycle.ps1"],
      ...["--entry-arg=-Candidate", "--entry-arg=C:\\GateInput\\candidate"],
      ...["--entry-arg=-Output", "--entry-arg=C:\\GateEvidence"],
      ...(values.report ? ["--copy", `${resolve(values.report)}=report`] : []),
      ...(values.report ? ["--entry-arg=-LoadReport", "--entry-arg=C:\\GateInput\\report"] : []),
      ...(values.part ? ["--entry-arg=-Part", `--entry-arg=${values.part}`] : []),
      ...(values["smart-app-control"] ? ["--smart-app-control"] : []),
    ]),
  );
}

const processes = (name: string) =>
  powershell(
    `Get-Process ${name} -ErrorAction SilentlyContinue | ForEach-Object { "$($_.Id) $($_.Path)" } | Sort-Object`,
  );

const manifests = () =>
  [process.env.APPDATA!, process.env.ProgramData!]
    .map((data) => join(data, "Autodesk/Revit/Addins"))
    .filter((folder) => existsSync(folder))
    .flatMap((folder) =>
      readdirSync(folder, { recursive: true, encoding: "utf8" }).map((name) => join(folder, name)),
    )
    .filter((path) => path.toLowerCase().endsWith(".addin"))
    .map((path) => ({ path, text: readFileSync(path, "utf8") }));

function needOnlyOurs(year: number, journals: string) {
  const file = (assembly: string) => basename(assembly.trim().replaceAll('"', "")).toLowerCase();
  const named = manifests()
    .filter(({ path }) => path.split(/[\\/]/).includes(String(year)))
    .flatMap(({ text }) => [...text.matchAll(/<Assembly>([^<]+)<\/Assembly>/gi)])
    .map(([, assembly]) => file(assembly!));
  const started = readdirSync(journals)
    .filter((name) => /^journal\.\d+\.txt$/.test(name))
    .map((name) => readFileSync(join(journals, name), "latin1"))
    .flatMap((text) => [
      ...text.matchAll(/Starting External (?:DB )?Application: .*, Assembly: ([^,]+),/g),
    ])
    .map(([, assembly]) => file(assembly!));
  const ours = started.filter((name) => name === "pe.app.dll");
  need(ours.length === 1, `Revit ${year} says it started Pe.App.dll ${ours.length} times`);
  const foreign = started.filter((name) => name !== "pe.app.dll" && named.includes(name));
  need(!foreign.length, `Revit ${year} started other add-ins: ${foreign.join(", ")}`);
}

const nonces = (value: unknown): unknown[] =>
  value && typeof value === "object"
    ? Object.entries(value).flatMap(([key, inner]) =>
        key.toLowerCase() === "nonce" && inner ? [inner] : nonces(inner),
      )
    : [];

function revit() {
  const asked = values.years?.split(",").map(Number);
  need(asked?.every(Number.isInteger) ?? true, "--years takes years, like 2025,2026");
  const candidate = readCandidate();
  const work = mkdtempSync(join(realpathSync.native(tmpdir()), "pe-ip-"));
  const install = join(work, "Local/Positive Energy/Pe.Tools");
  const state = join(work, "s");
  const outside = () => JSON.stringify([processes("Pe.Host,Pe.Host.Tray"), manifests()]);
  const before = outside();
  let alive = false;
  let passed = false;
  const cli = join(install, "cli/pe-sdk/pe-sdk.exe");

  const sdk = (...args: string[]) => {
    const done = read(cli, [...args, "--state-root", state, "--json"]);
    const answer = [done.stdout, done.stderr].map((text) => text.trim()).find((text) => text);
    return {
      ok: done.status === 0,
      text: `${done.stdout}${done.stderr}`,
      body: JSON.parse(answer ?? "null"),
    };
  };
  const must = (...args: string[]) => {
    const { ok, text, body } = sdk(...args);
    need(ok, `pe-sdk ${args.join(" ")} failed: ${text}`);
    return body;
  };

  const inRevit = (
    year: number,
    custody: "operator" | "user",
    check: (id: string, journal: string) => void,
  ) => {
    const id = `prove-installer-${year}-${custody}-${process.pid}`;
    const addin = join(work, `AppData/Autodesk/Revit/Addins/${year}/PeTools.addin`);
    alive = true;
    using _stop = {
      [Symbol.dispose]() {
        const stop = sdk("session", "stop", "--launch", id, "--unsaved", "discard");
        need(stop.body?.processStop?.confirmedDead, `Revit ${id} did not stop: ${stop.text}`);
        alive = false;
      },
    };
    const start = sdk(
      ...["session", "start", "--lane", "installed", "--product", `Pe.Tools=PeTools:${addin}`],
      ...["--year", String(year), "--launch-id", id, "--custody", custody],
      ...["--background", "--timeout-sec", "180"],
    );
    need(start.ok, `Revit ${year} did not start: ${start.text}`);
    check(id, start.body.session.journalPath);
  };

  {
    using _work = {
      [Symbol.dispose]() {
        if (alive) {
          console.warn(`Kept ${work}: its Revit may still run.`);
          return;
        }
        const gone = { recursive: true, force: true, maxRetries: 10 };
        for (const name of readdirSync(work).filter((name) => name !== "s"))
          rmSync(join(work, name), gone);
        if (!passed) {
          console.warn(`Kept Revit's journal and diagnostics: ${state}`);
          return;
        }
        try {
          rmSync(work, gone);
        } catch (error) {
          console.warn(`Delete ${work} later. Revit's database service may still use it: ${error}`);
        }
      },
    };
    run("msiexec.exe", ["/a", candidate.msi, "/qn", `TARGETDIR=${work}`]);
    renameSync(join(work, "LocalApp"), join(work, "Local"));
    const { version, years: supported } = json(join(install, "product.install.json"));
    const shipped: number[] = supported.map(Number);
    need(version === candidate.version, `The MSI installs ${version}, not ${candidate.version}`);
    const installs: { majorYear: number; targetFrameworkMoniker: string }[] = must("installs");
    const years = new Set(
      asked ?? installs.map((found) => found.majorYear).filter((year) => shipped.includes(year)),
    );
    need(years.size, `No Revit here is one that ${version} supports: ${shipped.join(", ")}`);

    const proveYear = (year: number) => {
      const runtime = installs
        .find((found) => found.majorYear === year)
        ?.targetFrameworkMoniker.replace(/-windows$/, "");
      need(runtime, `Revit ${year} is not installed here`);
      need(shipped.includes(year), `${version} does not support Revit ${year}`);
      const signing = [
        "--create-cert",
        "false",
        "--ensure-trust",
        "false",
        "--thumbprint",
        devCertThumbprint(),
      ];
      const assembly = join(install, "addins/Pe.App", String(year), "Pe.App.dll");
      must("dev-sign", ...signing, "--path", assembly);
      const [signature] = powershell(`(Get-AuthenticodeSignature '${assembly}').Status`);
      need(signature === "Valid", `The development certificate is not trusted here: ${signature}`);
      mkdirSync(join(install, "state/OneFind"), { recursive: true });
      writeFileSync(join(install, `state/OneFind/shortcut-seeded-${year}`), "");

      const request = `${process.pid}-${year}`;
      const product = ["--product-id", "Pe.Tools"];
      inRevit(year, "operator", (id, journal) => {
        const at = ["--launch", id, ...product];
        const status = must("agent", "status", ...at);
        const seen = [status.isApiReady, status.productId, status.productVersion, status.lane];
        need(
          String([...seen, status.runtimeTfm]) ===
            String([true, "Pe.Tools", version, "installed", runtime]),
          `Revit ${year} runs something else: ${JSON.stringify(status)}`,
        );
        need(resolve(status.installRoot) === install, `Installed root is ${status.installRoot}`);
        need(must("agent", "ping", ...at).ok, `Revit ${year} did not answer a ping`);
        need(must("docs", "list", ...at).documents.length === 0, "A document is open");
        const leaked = nonces([must("session", "status", "--launch", id), must("session", "list")]);
        need(!leaked.length, "A session's nonce is readable in status or list");
        needOnlyOurs(year, dirname(journal));
        const invoked = must(
          ...["ops", "invoke", ...at, "--request-id", request],
          ...[
            "--op",
            "pe.run",
            "--input-json",
            JSON.stringify({
              member: "cs:Pe.Revit.Global.Services.Host.RevitJournalOps.JournalTail",
              mode: "read",
              input: {},
            }),
          ],
        );
        need(/committed/i.test(invoked.verdict), `The operation ended ${JSON.stringify(invoked)}`);
      });
      for (const command of ["claims inspect", "claims reconcile", "ops get"]) {
        const claim = must(...command.split(" "), ...product, "--request-id", request);
        need(
          /committed/i.test((claim.terminal ?? claim).verdict),
          `After Revit ended, ${command} says ${JSON.stringify(claim)}`,
        );
      }

      inRevit(year, "user", (id) => {
        for (const command of ["session reset", "agent shutdown"]) {
          const refused = sdk(...command.split(" "), "--launch", id, ...product);
          need(
            !refused.ok && refused.text.includes("USER_OWNED_SESSION"),
            `${command} did not leave a person's Revit alone: ${refused.text}`,
          );
        }
        need(must("agent", "ping", "--launch", id, ...product).ok, "That Revit no longer answers");
      });
      console.log(`PASS Revit ${year}: Pe.Tools ${version} on ${runtime}`);
    };
    const failed: number[] = [];
    for (const year of years)
      try {
        proveYear(year);
      } catch (error) {
        if (alive) throw error;
        console.error(`FAIL Revit ${year}:`, error);
        failed.push(year);
      }
    need(!failed.length, `Failed in Revit ${failed.join(", ")} of ${[...years].join(", ")}`);
    passed = true;
  }
  need(outside() === before, "The installed Pe.Tools or the add-in folder of this machine changed");
}

const commands: Record<string, () => void> = { pack, lifecycle, revit, install, hold };
const command = commands[positionals[0] ?? ""];
if (values.help || !command) {
  console.log(USAGE);
  process.exit(values.help ? 0 : 2);
}
need(!values["expect-edits"] || command === hold, "--expect-edits is only for hold.");
if (process.platform !== "win32") {
  need(
    !values["throwaway-machine"] && !values.report,
    "--throwaway-machine and --report belong to one Windows machine, so they are never sent on. Start it there.",
  );
  const { emitNeedsAndExit } = await import("./needs.ts");
  if (command === install) throw Error("Run install on the throwaway Windows machine.");
  if (command === hold)
    emitNeedsAndExit("revit", ["windows-desk:revit", "windows-desk:installed-msi"]);
  if (command === revit) emitNeedsAndExit("windows", ["windows-desk:revit"]);
  emitNeedsAndExit("windows", command === lifecycle ? ["windows-desk:installed-msi"] : ["none"]);
}
command();
