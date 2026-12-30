"""Unified Pe.Tools verification and proof entry point.

    python tools/prove.py fast                          Linux/portable gate: C# builds + Python tests + verify:land
    python tools/prove.py win-os                        Windows-only OS & launcher tests (windows-tests.ts, junctions, workstation)
    python tools/prove.py msi [--pack-only|--prove-only] Pack unsigned Pe.Tools.msi via `pe-revit package` and run sandbox proof
    python tools/prove.py revit [--years 2025,2026,2024] Live Windows Revit acceptance proof (auto-detects CLR from RevitNET.runtimeconfig.json)
"""
from __future__ import annotations

import argparse
import csv
import ctypes
import hashlib
import importlib.util
import io
import json
import os
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile
import time

ROOT = Path(__file__).resolve().parent.parent
GEN_CS = ROOT / "dotnet/Pe.App.Generation/PeAppGeneration.cs"
PE_APP_CSPROJ = ROOT / "dotnet/Pe.App/Pe.App.csproj"
PE_GEN_CSPROJ = ROOT / "dotnet/Pe.App.Generation/Pe.App.Generation.csproj"
PE_TESTS_CSPROJ = ROOT / "dotnet/Pe.Revit.Tests/Pe.Revit.Tests.csproj"

SHARED_EDITING_SCRIPT = r"""
import { RevitAgentClient, interpretOpOutcome } from "@positive-energy/revit-client";
import { evidenceFor } from "../../packages/host-core/src/journal/cell-proof.ts";
import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import path from "node:path";

async function main() {
  const client = RevitAgentClient.fromLaunch(process.env.PE_PROOF_LAUNCH_ID!, "Pe.Tools", {
    cliBinary: "dotnet", cliPrefixArgs: ["tool", "run", "pe-revit", "--"],
    stateRoot: process.env.PE_PROOF_STATE_ROOT!, expectedProductId: "Pe.Tools", defaultTimeoutMs: 60_000,
  });
  const call = async (opName: string, expectedFence: any, input: any, metadata?: any) => {
    try { return interpretOpOutcome(await client.invokeOp({ requestId: randomUUID(), opName, expectedFence, input, metadata })); }
    catch (err: any) { if (err?.opEnvelope) return interpretOpOutcome(err.opEnvelope); throw err; }
  };
  try {
    const status = await client.getStatus();
    if (!status.isApiReady || status.productId !== "Pe.Tools") throw new Error(`Bad status: ${JSON.stringify(status)}`);
    const genStatus = await client.getGenerationStatus();
    const opened = await client.openDocument({ createNew: true, activate: true });
    const doc = (await client.listDocs()).documents.find((d) => d.key.id === opened.key.id) ?? opened;
    const beforeFence = doc.fence, beforeRev = beforeFence.revisionSequence;
    const ctx = await call("revit.context.summary", beforeFence, {});
    const targetElementId = (ctx.result as any)?.activeView?.handle?.elementId as number | undefined;
    if (ctx.kind !== "committed" || !targetElementId) throw new Error(`Bad context summary: ${JSON.stringify(ctx)}`);
    const detailBody = { edits: [{ elementId: targetElementId, parameterName: "Title on Sheet", value: "Stage3 Live Shared Proof" }], dryRun: true, expectedDocumentKey: doc.key.id };
    const detailMeta = { via: "stage3-shared-proof" };
    const detail = await call("revit.detail.parameter-values", beforeFence, detailBody, detailMeta);
    const current = (detail.result as any)?.results?.[0]?.current;
    if (detail.kind !== "committed" || !current) throw new Error(`Bad detail: ${JSON.stringify(detail)}`);
    const applyInput = {
      edits: [
        { elementId: targetElementId, parameterId: current.parameterId, value: "Stage3 Live Shared Proof", expected: current },
        { elementId: targetElementId, parameterName: "__PeStage3NonExistentParam__", value: "ShouldBeRefused" },
      ],
      dryRun: false, atomic: false, expectedDocumentKey: doc.key.id,
    };
    const apply = await call("revit.apply.parameter-values", beforeFence, applyInput, { via: "stage3-shared-proof", changeRevision: beforeRev });
    if (apply.kind !== "committed" || !apply.result) throw new Error(`Bad apply: ${JSON.stringify(apply)}`);
    const proofFn = evidenceFor({ key: "revit.apply.parameter-values", input: applyInput, result: apply.result });
    const [cell0, cell1] = [proofFn({ parameter: 0 }), proofFn({ parameter: 1 })];
    if (cell0 !== "committed" || cell1 !== "refused") throw new Error(`cell-proof mismatch: ${cell0}/${cell1}; applyInput=${JSON.stringify(applyInput)}; applyResult=${JSON.stringify(apply.result)}`);
    const docAfter = (await client.listDocs()).documents.find((d) => d.key.id === doc.key.id);
    if (!docAfter || docAfter.fence.revisionSequence <= beforeRev) throw new Error(`Revision did not advance: ${beforeRev}`);
    const readback = await call("revit.detail.parameter-values", docAfter.fence, detailBody, detailMeta);
    const observed = (readback.result as any)?.results?.[0]?.current?.rawValue ?? (readback.result as any)?.results?.[0]?.current?.displayValue;
    if (readback.kind !== "committed" || observed !== "Stage3 Live Shared Proof") throw new Error(`Readback mismatch: ${observed}`);
    const stale = await call("revit.detail.parameter-values", beforeFence, detailBody, detailMeta);
    if (stale.kind !== "refused_pre_effect" || stale.error?.code !== "DOC_FENCE_MISMATCH") throw new Error(`Bad stale refusal: ${JSON.stringify(stale)}`);
    const savedPath = path.join(process.env.PE_PROOF_TMP_DIR!, `stage3-saved-${process.env.PE_PROOF_YEAR ?? "revit"}.rvt`);
    const beforeKeyEpoch = docAfter.fence.keyEpoch ?? 0;
    const saved = await client.saveDocument({ documentKeyId: docAfter.key.id, mode: "save-as", targetPath: savedPath, overwrite: true, expectedFence: docAfter.fence });
    const afterKeyEpoch = saved.document.fence.keyEpoch ?? 0;
    if (!saved.saved || !existsSync(savedPath)) throw new Error(`docs.save save-as failed: ${JSON.stringify(saved)}`);
    if (afterKeyEpoch <= beforeKeyEpoch) throw new Error(`OpenFence.KeyEpoch did not bump on save-as: ${beforeKeyEpoch} -> ${afterKeyEpoch}`);
    const syncRelinquishChecks: Record<string, string> = {};
    for (const [label, relinquishAll] of [["none", false], ["all", true]] as const) {
      const out = await call("docs.save", saved.document.fence, { documentKeyId: saved.document.key.id, mode: "sync-to-central", relinquishAll, expectedFence: saved.document.fence });
      if (out.kind !== "refused_pre_effect" || out.error?.code !== "INVALID_REQUEST") throw new Error(`Unexpected sync result for relinquishAll=${relinquishAll}: ${JSON.stringify(out)}`);
      syncRelinquishChecks[label] = out.error.code;
    }
    console.log(JSON.stringify({
      ok: true, productId: status.productId, pipeName: status.pipeName, runtimeTfm: status.runtimeTfm,
      genMode: genStatus.mode, genCurrent: genStatus.currentGeneration, beforeRev, afterRev: docAfter.fence.revisionSequence,
      beforeKeyEpoch, afterKeyEpoch, cell0, cell1, readbackValue: observed, staleRefusalCode: stale.error.code,
      savedAs: saved.savedPath ?? savedPath, syncRelinquishChecks,
    }));
  } finally { await client.close(); }
}
main().catch((err) => { console.error(err); process.exit(1); });
"""


def resolve_cmd(args: list[str]) -> list[str]:
    items = [str(a) for a in args]
    if os.name == "nt" and items:
        resolved = shutil.which(items[0])
        if resolved and Path(resolved).suffix.lower() in {".cmd", ".bat"}:
            return ["cmd.exe", "/d", "/c", resolved, *items[1:]]
        if resolved:
            return [resolved, *items[1:]]
    return items


def run_step(args: list[str], *, cwd: Path = ROOT, env: dict[str, str] | None = None, check: bool = True) -> int:
    print(f"+ {' '.join(str(a) for a in args)}", flush=True)
    proc = subprocess.run(resolve_cmd(args), cwd=str(cwd), env=env)
    if check and proc.returncode != 0:
        raise SystemExit(proc.returncode)
    return proc.returncode


def run_capture(args: list[str], *, cwd: Path = ROOT, env: dict[str, str] | None = None, check: bool = True, timeout: int = 300) -> subprocess.CompletedProcess[str]:
    proc = subprocess.run(
        resolve_cmd(args), cwd=str(cwd), env=env,
        capture_output=True, text=True, encoding="utf-8", errors="replace", timeout=timeout,
    )
    if check and proc.returncode != 0:
        raise RuntimeError(f"Command failed (exit {proc.returncode}): {' '.join(map(str, args))}\n{proc.stdout[-2500:]}\n{proc.stderr[-1500:]}")
    return proc


def run_json(args: list[str], *, cwd: Path = ROOT, env: dict[str, str] | None = None, check: bool = True, timeout: int = 300):
    proc = run_capture(args, cwd=cwd, env=env, check=check, timeout=timeout)
    text = proc.stdout.strip() or (proc.stderr.strip() if not check else "")
    for line in reversed(text.splitlines()):
        s = line.strip()
        if s.startswith(("{", "[")):
            try:
                return json.loads(s), proc
            except json.JSONDecodeError:
                pass
    return json.loads(text), proc


def sha256_file(path: Path) -> str:
    h = hashlib.sha256()
    with path.open("rb") as f:
        for chunk in iter(lambda: f.read(1024 * 1024), b""):
            h.update(chunk)
    return h.hexdigest()


def git_head_sha(root: Path = ROOT) -> str:
    return run_capture(["git", "rev-parse", "HEAD"], cwd=root).stdout.strip()


def prove_fast(*, verify_only: bool = False) -> int:
    with_sdk = [sys.executable, "tools/workstation.py", "with-sdk-source", "--"]
    for cfg in ("Debug.R24", "Debug.R25", "Debug.R26"):
        run_step([*with_sdk, "dotnet", "build", "Pe.Tools.slnx", "-c", cfg, "-v:q", "-nologo"])
    run_step([sys.executable, "-m", "unittest", "discover", "-s", "tools", "-p", "test_*.py"])
    run_step(["mise", "run", "verify" if verify_only else "verify:land"])
    return 0


def prove_win_os() -> int:
    if os.name != "nt":
        print("prove.py win-os requires Windows (run on a Windows machine or runner).", file=sys.stderr)
        return 5
    run_step([sys.executable, "tools/test_clean.py", "-v"])
    run_step([sys.executable, "tools/test_workstation.py", "-v"])
    run_step(["node", "ts/scripts/windows-tests.ts"])
    return 0


def build_package_command(root: Path, source_revision: str, *, skip_signing: bool = True) -> list[str]:
    cmd = [
        "dotnet", "tool", "run", "pe-revit", "--", "package",
        "--manifest", str(root / "product.payloads.json"),
        "--repo-root", str(root),
        "--output-root", str(root / ".artifacts" / "release"),
        "--receipts-dir", str(root / ".artifacts" / "receipts"),
        "--source-revision", source_revision,
    ]
    if skip_signing:
        cmd.append("--skip-signing")
    return cmd


def collect_installer_candidate(root: Path, source_revision: str, output_dir: Path) -> Path:
    manifest = json.loads((root / "product.payloads.json").read_text(encoding="utf-8"))
    version = manifest["version"]
    artifacts = manifest.get("release", {}).get("artifacts") or []
    if "Msi" not in artifacts:
        raise RuntimeError("product.payloads.json must declare 'Msi' in release.artifacts.")
    receipts_dir = root / ".artifacts" / "receipts"
    if not receipts_dir.is_dir():
        raise RuntimeError(f"Missing receipts directory: {receipts_dir}")

    receipts = []
    for path in sorted(receipts_dir.glob("*.json")):
        receipts.append((path, json.loads(path.read_text(encoding="utf-8"))))

    if output_dir.exists():
        shutil.rmtree(output_dir)
    output_dir.mkdir(parents=True, exist_ok=True)

    for kind in artifacts:
        matching = [
            (path, data)
            for path, data in receipts
            if data.get("productKind") == kind
            and data.get("releaseVersion") == version
            and data.get("sourceRevision") == source_revision
        ]
        if len(matching) != 1:
            raise RuntimeError(
                f"Expected one {kind} receipt for {manifest['product']} {version} at {source_revision}; found {len(matching)}."
            )
        receipt_path, data = matching[0]
        artifact_path = Path(data["path"])
        if not artifact_path.is_file():
            raise RuntimeError(f"Receipt {receipt_path} points to missing artifact: {artifact_path}")
        actual_hash = sha256_file(artifact_path)
        expected_hash = str(data.get("sha256") or "").lower()
        if actual_hash.lower() != expected_hash:
            raise RuntimeError(
                f"Artifact {artifact_path} SHA-256 mismatch: expected {expected_hash}, got {actual_hash}."
            )
        shutil.copy2(artifact_path, output_dir / artifact_path.name)
        shutil.copy2(receipt_path, output_dir / receipt_path.name)

    sums_lines = []
    for item in sorted(output_dir.iterdir(), key=lambda p: p.name):
        if item.is_file():
            sums_lines.append(f"{sha256_file(item).lower()}  {item.name}")
    (output_dir / "SHA256SUMS").write_text("\n".join(sums_lines) + "\n", encoding="utf-8")

    sandbox_src = resolve_sdk_sandbox_dir(root)
    if sandbox_src is not None and sandbox_src.is_dir():
        shutil.copytree(sandbox_src, output_dir / "sdk-release-sandbox")
    elif (root / "global.json").is_file():
        raise RuntimeError(
            f"Pinned SDK release-sandbox directory not found (expected {sandbox_src})."
        )
    return output_dir


def resolve_sdk_sandbox_dir(root: Path = ROOT, candidate_dir: Path | None = None) -> Path | None:
    explicit = os.environ.get("PE_SDK_RELEASE_SANDBOX", "").strip()
    if explicit and Path(explicit).is_dir():
        return Path(explicit)
    if candidate_dir is not None:
        bundled = candidate_dir / "sdk-release-sandbox"
        if bundled.is_dir():
            return bundled
    global_json = root / "global.json"
    if not global_json.is_file():
        return None
    pin = json.loads(global_json.read_text(encoding="utf-8"))["msbuild-sdks"]["Pe.Revit.Sdk"]
    nuget = Path(os.environ.get("NUGET_PACKAGES") or (Path.home() / ".nuget" / "packages"))
    return nuget / "pe.revit.sdk" / pin.lower() / "tools" / "release-sandbox"


def _seed_wsb_proof_cert(sandbox_mod, session: dict) -> None:
    script = r"""
New-Item -ItemType Directory -Path 'C:\GateTemp' -Force | Out-Null
$cert = New-SelfSignedCertificate -Type CodeSigningCert -Subject 'CN=Pe.Tools Sandbox Proof' -CertStoreLocation 'Cert:\LocalMachine\My' -KeyExportPolicy Exportable -NotAfter (Get-Date).AddDays(2)
$cerPath = 'C:\GateTemp\sandbox-proof.cer'
$pfxPath = 'C:\GateTemp\sandbox-proof.pfx'
$pwd = ConvertTo-SecureString 'sandbox-proof' -AsPlainText -Force
$null = Export-Certificate -Cert $cert -FilePath $cerPath -Force
$null = Export-PfxCertificate -Cert $cert -FilePath $pfxPath -Password $pwd -Force
& certutil.exe -f -addstore Root $cerPath
if ($LASTEXITCODE -ne 0) { throw "certutil Root failed: $LASTEXITCODE" }
& certutil.exe -f -addstore TrustedPublisher $cerPath
if ($LASTEXITCODE -ne 0) { throw "certutil TrustedPublisher failed: $LASTEXITCODE" }
"""
    res = sandbox_mod.wsb_exec_ps(
        session["id"],
        script,
        run_as="System",
        timeout=60,
        guest_log=r"C:\GateEvidence\proof-cert-seed.error.txt",
    )
    print(json.dumps({"guestProofCertSeed": res}), flush=True)
    if res["exitCode"] != 0:
        raise RuntimeError(f"Failed to seed disposable sandbox code-signing cert: {res}")


def prove_msi(
    *,
    pack_only: bool = False,
    prove_only: bool = False,
    candidate_dir: Path | None = None,
    output_dir: Path | None = None,
    source_revision: str | None = None,
) -> int:
    if os.name != "nt":
        print("prove.py msi requires Windows.", file=sys.stderr)
        return 5
    sha = source_revision or os.environ.get("GITHUB_SHA") or git_head_sha(ROOT)
    candidate = candidate_dir or (ROOT / ".artifacts" / "installer-candidate")
    evidence = output_dir or (ROOT / ".artifacts" / "installer-proof")

    if not prove_only:
        env = {
            **os.environ,
            "PeDistributionBuild": "true",
            "PATH": f"{ROOT / 'ts' / 'node_modules' / '.bin'}{os.pathsep}{os.environ.get('PATH', '')}",
        }
        run_step(build_package_command(ROOT, sha, skip_signing=True), env=env)
        collect_installer_candidate(ROOT, sha, candidate)
        print(f"Collected unsigned installer candidate in {candidate}", flush=True)
        if pack_only:
            return 0

    sandbox_dir = resolve_sdk_sandbox_dir(ROOT, candidate_dir=candidate)
    if sandbox_dir is None or not sandbox_dir.is_dir():
        raise SystemExit(f"Missing SDK release-sandbox directory (checked candidate and NuGet cache): {sandbox_dir}")
    proof_env = {**os.environ, "PE_SDK_RELEASE_SANDBOX": str(sandbox_dir)}

    run_step(
        ["powershell.exe", "-NoProfile", "-ExecutionPolicy", "Bypass", "-File", str(ROOT / "tools/release-sandbox/Check.ps1")],
        env=proof_env,
    )
    if os.environ.get("CI") or os.environ.get("USERNAME") == "WDAGUtilityAccount":
        run_step(
            [
                "powershell.exe", "-NoProfile", "-ExecutionPolicy", "Bypass", "-File",
                str(ROOT / "tools/release-sandbox/Lifecycle.ps1"),
                "-CandidateDirectory", str(candidate),
                "-Output", str(evidence),
            ],
            env=proof_env,
        )
    else:
        sandbox_py = sandbox_dir / "sandbox.py"
        if not sandbox_py.is_file():
            raise SystemExit(f"Missing SDK Windows Sandbox launcher: {sandbox_py}")
        if evidence.exists():
            shutil.rmtree(evidence)
        mod_spec = importlib.util.spec_from_file_location("pe_sdk_sandbox", sandbox_py)
        if mod_spec is None or mod_spec.loader is None:
            raise SystemExit(f"Could not load SDK sandbox module: {sandbox_py}")
        sandbox_mod = importlib.util.module_from_spec(mod_spec)
        sys.modules["pe_sdk_sandbox"] = sandbox_mod
        mod_spec.loader.exec_module(sandbox_mod)
        run_spec = sandbox_mod.SandboxRunSpec(
            entry_script="tools/sdk-release-sandbox/Lifecycle.ps1",
            entry_args=(
                "-CandidateDirectory",
                r"C:\GateInput\candidate",
                "-Output",
                r"C:\GateEvidence",
            ),
            copy_items=(
                sandbox_mod.CopySpec(source=candidate, guest_rel="candidate"),
                sandbox_mod.CopySpec(
                    source=ROOT / "tools/release-sandbox/Lifecycle.ps1",
                    guest_rel="tools/sdk-release-sandbox/Lifecycle.ps1",
                ),
            ),
        )
        out = sandbox_mod.run_lifecycle(
            evidence,
            run_spec,
            harness_dir=sandbox_dir,
            before_exec=lambda session: _seed_wsb_proof_cert(sandbox_mod, session),
            replace=True,
        )
        print(json.dumps(out, indent=2), flush=True)
        if not out.get("proven"):
            raise SystemExit(1)
    return 0


def _pe_revit(*args: str, state_root: Path | None = None, check: bool = True, timeout: int = 300):
    return run_json(
        ["dotnet", "tool", "run", "pe-revit", "--", *args, *(["--state-root", str(state_root)] if state_root is not None else [])],
        check=check,
        timeout=timeout,
    )


def _snapshot_dir_sha256(root: Path) -> dict[str, str]:
    return {} if not root.is_dir() else {p.relative_to(root).as_posix(): sha256_file(p) for p in sorted(root.rglob("*")) if p.is_file()}


def _list_revit_pids() -> set[int]:
    proc = run_capture(["tasklist.exe", "/FO", "CSV", "/NH", "/FI", "IMAGENAME eq Revit.exe"], check=False, timeout=20)
    return {int(r[1]) for r in csv.reader(io.StringIO(proc.stdout)) if len(r) >= 2 and r[1].isdigit()}


def _pid_alive(pid: int) -> bool:
    if not isinstance(pid, int) or pid <= 0:
        return False
    handle = ctypes.windll.kernel32.OpenProcess(0x1000, False, pid)
    if not handle:
        return False
    try:
        code = ctypes.c_ulong()
        return bool(ctypes.windll.kernel32.GetExitCodeProcess(handle, ctypes.byref(code))) and code.value == 259
    finally:
        ctypes.windll.kernel32.CloseHandle(handle)


def _active_badge_pids(roots: list[Path]) -> set[int]:
    pids: set[int] = set()
    for root in roots:
        for f in (root.rglob("*.json") if root.is_dir() else ()):
            if "badge" not in f.name.lower() and "sessions" not in f.parts:
                continue
            try:
                data = json.loads(f.read_text(encoding="utf-8"))
            except (OSError, ValueError):
                continue
            for key in ("companionPid", "badgeCompanionPid", "badgePid"):
                if isinstance(data, dict) and isinstance(data.get(key), int) and _pid_alive(data[key]):
                    pids.add(data[key])
    return pids


def _assert_no_nonce(obj, label: str) -> None:
    if isinstance(obj, dict):
        for k, v in obj.items():
            if k.lower() == "nonce" and v not in (None, ""):
                raise AssertionError(f"{label}: non-empty nonce leaked at {k}")
            _assert_no_nonce(v, label)
    elif isinstance(obj, list):
        for item in obj:
            _assert_no_nonce(item, label)


def detect_revit_clr(install_dir: Path) -> str:
    rc_path = install_dir / "RevitNET.runtimeconfig.json"
    if not rc_path.is_file():
        return "net48"
    data = json.loads(rc_path.read_text(encoding="utf-8"))
    tfm = str((data.get("runtimeOptions") or {}).get("tfm") or "").strip().lower()
    if tfm.endswith("-windows"):
        tfm = tfm[: -len("-windows")]
    if not tfm:
        raise RuntimeError(f"Missing runtimeOptions.tfm in {rc_path}")
    return tfm


def revit_build_spec(year: int, clr: str) -> tuple[str, str, list[str]]:
    cfg = f"Debug.R{str(year)[-2:]}"
    if clr == "net48":
        return cfg, "net48", []
    return cfg, f"{clr}-windows", [f"-p:PeRevitClr={clr}"]


def parse_revit_years(raw: str | None, available: list[int]) -> list[int]:
    supported = (2025, 2026, 2024)
    if not raw or not raw.strip():
        chosen = [y for y in (2026, 2024) if y in available]
        return chosen or [y for y in supported if y in available]
    if raw.strip().lower() == "all":
        return [y for y in supported if y in available]
    years: list[int] = []
    for tok in raw.replace(";", ",").split(","):
        s = tok.strip()
        if not s:
            continue
        if not s.isdigit() or int(s) not in supported:
            raise ValueError(f"Unsupported Revit year '{s}'; expected one of {supported} or 'all'.")
        yr = int(s)
        if yr not in available:
            raise RuntimeError(f"Requested Revit {yr} is not installed (installed: {available}).")
        if yr not in years:
            years.append(yr)
    if not years:
        raise ValueError("No Revit years selected.")
    return years


def _discover_revit_installs() -> dict[int, dict]:
    raw, _ = _pe_revit("installs", "--json")
    rows = raw if isinstance(raw, list) else raw.get("installs", [])
    installs: dict[int, dict] = {}
    for row in rows:
        yr = int(row["majorYear"])
        install_dir = Path(row["installDir"])
        observed_clr = detect_revit_clr(install_dir)
        reported_clr = str(row.get("targetFrameworkMoniker") or "").strip().lower()
        if reported_clr.endswith("-windows"):
            reported_clr = reported_clr[: -len("-windows")]
        if reported_clr != observed_clr:
            raise RuntimeError(
                f"Revit {yr} CLR mismatch: RevitNET.runtimeconfig.json={observed_clr} vs pe-revit installs={reported_clr}"
            )
        installs[yr] = {**row, "observedClr": observed_clr}
    return installs


def _foreign_addin_modules(pid: int, year: int, appdata_addins: Path) -> tuple[list[str], int]:
    programdata_addins = Path(os.environ.get("ProgramData", r"C:\ProgramData")) / "Autodesk/Revit/Addins"
    foreign_markers = {"pe.revit.sdk.bootstrap.dll", "bluebeamaddin21.dll", "formitconverter.dll"}
    discovered_addins = 0
    for root in (appdata_addins / str(year), programdata_addins / str(year)):
        if not root.is_dir():
            continue
        for addin in root.glob("*.addin"):
            discovered_addins += 1
            text = addin.read_text(encoding="utf-8", errors="replace")
            low = text.lower()
            if "<assembly>" in low and "</assembly>" in low:
                start = low.index("<assembly>") + len("<assembly>")
                end = low.index("</assembly>", start)
                asm_name = Path(text[start:end].strip().strip('"')).name.lower()
                if asm_name and asm_name != "pe.app.dll":
                    foreign_markers.add(asm_name)
    proc = run_capture(
        ["powershell.exe", "-NoProfile", "-Command", f"(Get-Process -Id {pid}).Modules | ForEach-Object {{ $_.FileName }}"],
        check=False,
        timeout=30,
    )
    if proc.returncode != 0:
        raise RuntimeError(f"Failed to enumerate loaded modules for Revit PID {pid}: {proc.stderr}")
    appdata_prefix = str(appdata_addins.resolve()).lower()
    programdata_prefix = str(programdata_addins.resolve()).lower()
    hits: list[str] = []
    for line in proc.stdout.splitlines():
        mod = line.strip()
        if not mod:
            continue
        mod_low = mod.lower()
        name_low = Path(mod).name.lower()
        if mod_low.startswith(appdata_prefix) or mod_low.startswith(programdata_prefix) or name_low in foreign_markers:
            hits.append(mod)
    return sorted(set(hits)), discovered_addins


def _find_pe_app_out(config: str, tfm: str) -> Path:
    for c in (ROOT / "dotnet/Pe.App/bin" / config / tfm, ROOT / ".artifacts/bin/Pe.App" / config / tfm):
        if (c / "Pe.App.dll").is_file():
            return c
    raise FileNotFoundError(f"Pe.App.dll not found for {config}/{tfm}")


def _assert_reload_clean(label: str, hr: dict) -> None:
    rr = hr.get("reloadResult") or {}
    print(f"[proof 2] {label} hr result: {json.dumps(hr)}", flush=True)
    assert hr.get("applied") is True and hr.get("restarted") is False and rr.get("retirementVerified") is True, hr
    assert rr.get("oldAlcCollected") is True and rr.get("oldAssemblyCollected") is True, hr
    assert rr.get("shadowFilesTotal", 0) > 0 and rr.get("shadowFilesDeleted") == rr.get("shadowFilesTotal"), hr


def prove_revit(years: str | None = None) -> int:
    if os.name != "nt":
        print("prove.py revit requires Windows with Revit installed.", file=sys.stderr)
        return 5
    appdata_addins = Path(os.environ["APPDATA"]) / "Autodesk/Revit/Addins"
    default_sdk_root = Path(os.environ["LOCALAPPDATA"]) / "Pe.Revit.Sdk"
    addins_before, revits_before = _snapshot_dir_sha256(appdata_addins), _list_revit_pids()
    tmp_root = Path(tempfile.mkdtemp(prefix="pe-revit-proof-"))
    state_root = tmp_root / "state"
    state_root.mkdir(parents=True, exist_ok=True)
    started_launches: list[str] = []
    manual_procs: list[subprocess.Popen] = []
    stray_badges: list[int] = []
    orig_gen_cs = GEN_CS.read_text(encoding="utf-8")
    year_reports: dict[str, dict] = {}

    try:
        run_capture([sys.executable, "tools/workstation.py", "stage-npm-client"])
        run_capture(["pnpm", "--dir", "ts", "install", "--frozen-lockfile", "--prefer-offline"])
        with_sdk = [sys.executable, "tools/workstation.py", "with-sdk-source", "--"]
        run_capture([*with_sdk, "dotnet", "tool", "restore"])
        run_capture([*with_sdk, "node", "ts/packages/host-contracts/scripts/ops-catalog-hash.ts"], timeout=300)

        installs = _discover_revit_installs()
        selected_years = parse_revit_years(years, sorted(installs))
        print(
            "[proof 0] installs="
            + json.dumps(
                {
                    str(y): {
                        "productVersion": installs[y].get("productVersion"),
                        "clr": installs[y]["observedClr"],
                        "installDir": installs[y].get("installDir"),
                    }
                    for y in selected_years
                }
            ),
            flush=True,
        )

        build_targets: dict[int, tuple[str, str, list[str], Path]] = {}
        for yr in selected_years:
            clr = installs[yr]["observedClr"]
            cfg, tfm, extra = revit_build_spec(yr, clr)
            projects = (PE_APP_CSPROJ, PE_GEN_CSPROJ, PE_TESTS_CSPROJ) if clr != "net48" else (PE_APP_CSPROJ,)
            for proj in projects:
                run_capture([*with_sdk, "dotnet", "build", str(proj), "-c", cfg, *extra, "-v:q", "-nologo"])
            app_out = _find_pe_app_out(cfg, tfm)
            if clr != "net48":
                assert (app_out / "generation/Pe.App.Generation.dll").is_file() and not (app_out / "Pe.Revit.Global.dll").is_file()
            else:
                _pe_revit("dev-sign", "--create-cert", "--ensure-trust", "--path", str(app_out), "--json")
            build_targets[yr] = (cfg, tfm, extra, app_out)

        for yr in selected_years:
            info = installs[yr]
            clr = info["observedClr"]
            cfg, tfm, _, app_out = build_targets[yr]

            if clr == "net48":
                lid = f"s3-r{yr}-{int(time.time())}"
                _pe_revit("session", "start", "--project", str(PE_APP_CSPROJ), "--year", str(yr), "--configuration", cfg,
                          "--launch-id", lid, "--timeout-sec", "120", "--background", "--json", state_root=state_root, timeout=240)
                started_launches.append(lid)
                st, _ = _pe_revit("session", "status", "--launch", lid, "--json", state_root=state_root)
                _assert_no_nonce(st, f"r{yr} status")
                ag, _ = _pe_revit("agent", "status", "--launch", lid, "--product-id", "Pe.Tools", "--json", state_root=state_root)
                assert ag.get("isApiReady") is True and ag.get("productId") == "Pe.Tools" and ag.get("runtimeTfm") == clr, ag
                pid = (st.get("session") or st).get("process", {}).get("pid")
                foreign, suppressed_total = _foreign_addin_modules(pid, yr, appdata_addins)
                assert not foreign, f"R{yr} loaded foreign add-ins: {foreign}"
                hr, _ = _pe_revit("session", "hr", "--launch", lid, "--project", str(PE_GEN_CSPROJ), "--configuration", cfg,
                                  "--json", state_root=state_root, check=False)
                assert hr.get("restartRequired") is True, hr
                stop_res, _ = _pe_revit("session", "stop", "--launch", lid, "--unsaved", "discard", "--json", state_root=state_root)
                started_launches.remove(lid)
                assert (stop_res.get("processStop") or {}).get("confirmedDead") is True and not _pid_alive(pid)
                year_reports[str(yr)] = {
                    "productVersion": info.get("productVersion"),
                    "observedClr": clr,
                    "runtimeTfm": ag.get("runtimeTfm"),
                    "foreignAddinsLoaded": len(foreign),
                    "foreignAddinsSuppressed": suppressed_total,
                    "restartRequired": hr.get("restartRequired"),
                }
                print(f"[proof 6] PASS r{yr} net48 runtimeTfm={ag.get('runtimeTfm')} foreign=0/{suppressed_total} restartRequired={hr.get('restartRequired')}", flush=True)
                continue

            lid = f"s3-r{yr}-{int(time.time())}"
            start_res, _ = _pe_revit("session", "start", "--project", str(PE_APP_CSPROJ), "--year", str(yr), "--configuration", cfg,
                                     "--launch-id", lid, "--timeout-sec", "120", "--background", "--json", state_root=state_root, timeout=240)
            started_launches.append(lid)
            status_res, _ = _pe_revit("session", "status", "--launch", lid, "--json", state_root=state_root)
            _assert_no_nonce((start_res, status_res), f"r{yr} session")
            agent_status, _ = _pe_revit("agent", "status", "--launch", lid, "--product-id", "Pe.Tools", "--json", state_root=state_root)
            agent_ping, _ = _pe_revit("agent", "ping", "--launch", lid, "--product-id", "Pe.Tools", "--json", state_root=state_root)
            docs_list, _ = _pe_revit("docs", "list", "--launch", lid, "--product-id", "Pe.Tools", "--json", state_root=state_root)
            assert agent_status.get("isApiReady") is True and agent_status.get("productId") == "Pe.Tools", agent_status
            assert agent_status.get("runtimeTfm") == clr, f"R{yr} runtimeTfm mismatch: {agent_status.get('runtimeTfm')} != {clr}"
            assert agent_ping.get("ok") is True and isinstance(docs_list, dict)
            r_pid = (status_res.get("session") or status_res).get("process", {}).get("pid")
            foreign, suppressed_total = _foreign_addin_modules(r_pid, yr, appdata_addins)
            assert not foreign, f"R{yr} loaded foreign add-ins: {foreign}"
            print(f"[proof 1] PASS r{yr} launch={lid} pid={r_pid} runtimeTfm={agent_status.get('runtimeTfm')} foreign=0/{suppressed_total} ping={agent_ping.get('ok')}", flush=True)

            host_dir = ROOT / "ts/apps/host"
            probe = host_dir / f".stage3-live-proof-r{yr}.tmp.ts"
            probe.write_text(SHARED_EDITING_SCRIPT, encoding="utf-8")
            try:
                shared_res, _ = run_json(
                    ["pnpm", "exec", "tsx", str(probe)], cwd=host_dir, timeout=180,
                    env={**os.environ, "PE_PROOF_LAUNCH_ID": lid, "PE_PROOF_STATE_ROOT": str(state_root), "PE_PROOF_TMP_DIR": str(tmp_root), "PE_PROOF_YEAR": str(yr)},
                )
            finally:
                probe.unlink(missing_ok=True)
            assert shared_res.get("ok") is True
            print(f"[proof 3A] PASS r{yr} {json.dumps(shared_res)}", flush=True)

            durable_req_id = f"stage3-durable-{lid}"
            durable_op, _ = _pe_revit("ops", "invoke", "--launch", lid, "--product-id", "Pe.Tools", "--request-id", durable_req_id,
                                      "--op", "revit.context.summary", "--input-json", "{}", "--json", state_root=state_root)
            assert str(durable_op.get("verdict") or "").lower() == "committed", durable_op

            assert 'public string Revision => "1";' in orig_gen_cs
            probe_cls = (
                '\ninternal sealed class Stage3ReloadProbeHandler(string marker) : Pe.Revit.Public.Operations.IPeOperationHandler {\n'
                '    public Pe.Revit.Public.Operations.PeOperationDescriptor Descriptor { get; } = new("pe.stage3.reload-probe", Pe.Revit.Public.Wire.EffectClass.ReadOnly, "Stage 3 live reload probe");\n'
                '    public Pe.Revit.Public.Operations.PeOperationOutcome Execute(Pe.Revit.Public.Operations.IPeOperationContext context) =>\n'
                '        Pe.Revit.Public.Operations.PeOperationOutcome.Committed("{\\"marker\\":\\"" + marker + "\\",\\"gen\\":2}", Pe.Revit.Public.Wire.EffectKnowledge.None);\n}\n'
            )
            GEN_CS.write_text(
                orig_gen_cs.replace('public string Revision => "1";', 'public string Revision => "stage3-live-gen2";', 1)
                .replace("        this._ownerToken = PeAppShell.ClaimGenerationOwnership();",
                         '        host.Catalog.Register(new Stage3ReloadProbeHandler("stage3-live-gen2"));\n        this._ownerToken = PeAppShell.ClaimGenerationOwnership();', 1)
                + probe_cls, encoding="utf-8",
            )
            hr1, hr1_proc = _pe_revit("session", "hr", "--launch", lid, "--project", str(PE_GEN_CSPROJ), "--configuration", cfg, "--json", state_root=state_root, timeout=240, check=False)
            if hr1_proc.returncode != 0:
                print(f"[proof 2] r{yr} g1->g2 NONZERO exit={hr1_proc.returncode}\nSTDOUT:\n{hr1_proc.stdout}\nSTDERR:\n{hr1_proc.stderr}", flush=True)
            _assert_reload_clean(f"r{yr} g1->g2", hr1)
            assert hr1_proc.returncode == 0
            probe_res, _ = _pe_revit("ops", "invoke", "--launch", lid, "--product-id", "Pe.Tools", "--request-id", f"stage3-reload-probe-{lid}",
                                     "--op", "pe.stage3.reload-probe", "--input-json", "{}", "--json", state_root=state_root)
            assert "stage3-live-gen2" in json.dumps(probe_res)
            GEN_CS.write_text(orig_gen_cs, encoding="utf-8")
            hr2, hr2_proc = _pe_revit("session", "hr", "--launch", lid, "--project", str(PE_GEN_CSPROJ), "--configuration", cfg, "--json", state_root=state_root, timeout=240, check=False)
            if hr2_proc.returncode != 0:
                print(f"[proof 2] r{yr} g2->g3 NONZERO exit={hr2_proc.returncode}\nSTDOUT:\n{hr2_proc.stdout}\nSTDERR:\n{hr2_proc.stderr}", flush=True)
            _assert_reload_clean(f"r{yr} g2->g3", hr2)
            assert hr2_proc.returncode == 0

            test_passed_total = 0
            for pattern in ("*BridgeDocumentWireTests*", "*OpenDocumentIdentityTests*", "*ReviewedStepChainProofTests*"):
                tres, _ = _pe_revit("test", "--attach", "--no-hr", "--no-build", "--launch", lid, "--project", str(PE_TESTS_CSPROJ),
                                    "--configuration", cfg, "--match", pattern, "--json", state_root=state_root, timeout=240)
                tr = tres.get("testResult") or tres
                assert tr.get("failed", 1) == 0 and tr.get("passed", 0) > 0, f"R{yr} test {pattern} failed: {tres}"
                test_passed_total += int(tr.get("passed", 0))
                print(f"[proof 4] PASS r{yr} {pattern} passed={tr.get('passed')} durationMs={tr.get('durationMs')}", flush=True)

            stop_res, _ = _pe_revit("session", "stop", "--launch", lid, "--unsaved", "discard", "--json", state_root=state_root)
            started_launches.remove(lid)
            assert (stop_res.get("processStop") or {}).get("confirmedDead") is True and not _pid_alive(r_pid)

            for cmd in (("claims", "inspect"), ("claims", "reconcile"), ("ops", "get")):
                rec, _ = _pe_revit(*cmd, "--product-id", "Pe.Tools", "--request-id", durable_req_id, "--json", state_root=state_root)
                assert str((rec.get("terminal") or rec).get("verdict") or "").lower() == "committed", (cmd, rec)
            print(f"[proof 3B] PASS r{yr} post-exit claim recovery req={durable_req_id}", flush=True)

            install_root = tmp_root / f"installed-pe-tools-{yr}"
            install_addin_dir = install_root / f"addins/PeTools/{yr}"
            shutil.copytree(app_out, install_addin_dir)
            _pe_revit("dev-sign", "--create-cert", "--ensure-trust", "--path", str(install_addin_dir), "--json")
            (install_root / "product.install.json").write_text(json.dumps({"product": "Pe.Tools", "version": "0.7.54", "lane": "installed"}), encoding="utf-8")
            jdir = tmp_root / f"user-owned-journal-{yr}"
            jdir.mkdir(parents=True, exist_ok=True)
            (jdir / "AddInsSettings.json").write_text('{"DisableAllAddIns":false,"AddInItemSettings":[]}', encoding="utf-8")
            (jdir / "journal.0000.txt").write_text(f"' Build: {yr}\r\nDim Jrn\r\nSet Jrn = CrsJournalScript\r\n", encoding="utf-8")
            sdk_addin = next(install_addin_dir.glob("*.addin")).read_text(encoding="utf-8")
            (jdir / "00_PeTools.addin").write_text(sdk_addin.replace("<Assembly>Pe.App.dll</Assembly>", f"<Assembly>{install_addin_dir / 'Pe.App.dll'}</Assembly>"), encoding="utf-8")
            uenv = {k: v for k, v in os.environ.items() if k not in ("PE_REVIT_INTENT_DIR", "PE_REVIT_STATE_ROOT")} | {"PE_REVIT_DISABLE_BADGE": "1"}
            user_proc = subprocess.Popen([info["revitExePath"], str(jdir / "journal.0000.txt")], cwd=str(jdir), env=uenv)
            manual_procs.append(user_proc)
            user_session, deadline = None, time.time() + 180
            while time.time() < deadline and user_session is None:
                listed, _ = _pe_revit("session", "list", "--json")
                rows = listed if isinstance(listed, list) else listed.get("sessions", [])
                user_session = next((s for s in rows if (s.get("process") or {}).get("pid") == user_proc.pid), None)
                if user_session is None:
                    time.sleep(2)
            assert user_session is not None and user_session.get("custody") == "user-owned", user_session
            _assert_no_nonce(user_session, f"r{yr} user-owned session")
            user_lid = user_session["launchId"]
            refused, rproc = _pe_revit("session", "stop", "--launch", user_lid, "--json", check=False)
            assert rproc.returncode != 0 and "USER_OWNED_SESSION" in (json.dumps(refused) + rproc.stderr) and _pid_alive(user_proc.pid)
            user_proc.kill()
            user_proc.wait(timeout=30)
            manual_procs.remove(user_proc)
            for p in (default_sdk_root / "sessions" / f"{user_lid}.json", default_sdk_root / "sessions/user-receipts" / f"{user_lid}.PeTools.ready.json"):
                p.unlink(missing_ok=True)
            print(f"[proof 5] PASS r{yr} user-owned refusal launch={user_lid} exit={rproc.returncode}", flush=True)

            year_reports[str(yr)] = {
                "productVersion": info.get("productVersion"),
                "observedClr": clr,
                "runtimeTfm": agent_status.get("runtimeTfm"),
                "foreignAddinsLoaded": len(foreign),
                "foreignAddinsSuppressed": suppressed_total,
                "keyEpoch": [shared_res.get("beforeKeyEpoch"), shared_res.get("afterKeyEpoch")],
                "g1g2": hr1.get("reloadResult"),
                "g2g3": hr2.get("reloadResult"),
                "staTestsPassed": test_passed_total,
                "userOwnedRefusalExit": rproc.returncode,
            }
    finally:
        if GEN_CS.read_text(encoding="utf-8") != orig_gen_cs:
            GEN_CS.write_text(orig_gen_cs, encoding="utf-8")
        for lid in list(started_launches):
            try:
                _pe_revit("session", "stop", "--launch", lid, "--unsaved", "discard", "--force", "--json", state_root=state_root, check=False)
            except Exception:
                pass
        for proc in list(manual_procs):
            proc.kill()
        time.sleep(2)
        stray_badges = sorted(_active_badge_pids([state_root, default_sdk_root]))
        shutil.rmtree(tmp_root, ignore_errors=True)

    stray_revits = sorted(_list_revit_pids() - revits_before)
    addins_after = _snapshot_dir_sha256(appdata_addins)
    summary = {
        "STRAY_REVITS": len(stray_revits),
        "STRAY_BADGES": len(stray_badges),
        "APPDATA_ADDINS_COUNT": len(addins_after),
        "APPDATA_ADDINS_IDENTICAL": addins_before == addins_after,
        "YEARS": year_reports,
    }
    print(f"[proof 7] teardown={json.dumps(summary)}", flush=True)
    assert summary["STRAY_REVITS"] == 0 and summary["STRAY_BADGES"] == 0 and summary["APPDATA_ADDINS_IDENTICAL"], (stray_revits, stray_badges)
    print("STAGE3_LIVE_REVIT_PROOF_PASS " + json.dumps(summary), flush=True)
    return 0


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    sub = parser.add_subparsers(dest="mode", required=True)
    p_fast = sub.add_parser("fast", help="Run Linux/portable verification (C# builds + Python tests + verify:land)")
    p_fast.add_argument("--verify-only", action="store_true", help="Run `mise run verify` instead of `verify:land`")
    sub.add_parser("win-os", help="Run Windows-only OS & launcher tests")
    p_msi = sub.add_parser("msi", help="Pack unsigned Pe.Tools.msi via `pe-revit package` and run sandbox proof")
    p_msi.add_argument("--pack-only", action="store_true", help="Only pack and collect receipts/SHA256SUMS")
    p_msi.add_argument("--prove-only", action="store_true", help="Only run Check.ps1 + Lifecycle.ps1 on an existing candidate")
    p_msi.add_argument("--candidate-dir", type=Path, default=None)
    p_msi.add_argument("--output", type=Path, default=None)
    p_msi.add_argument("--source-revision", default=None)
    p_revit = sub.add_parser("revit", help="Run live Windows Revit acceptance proof")
    p_revit.add_argument("--years", default=None, help="Comma-separated Revit years (2024,2025,2026) or 'all'")
    args = parser.parse_args(argv)
    if args.mode == "fast":
        return prove_fast(verify_only=args.verify_only)
    if args.mode == "win-os":
        return prove_win_os()
    if args.mode == "msi":
        return prove_msi(
            pack_only=args.pack_only,
            prove_only=args.prove_only,
            candidate_dir=args.candidate_dir,
            output_dir=args.output,
            source_revision=args.source_revision,
        )
    if args.mode == "revit":
        return prove_revit(years=args.years)
    return 2


if __name__ == "__main__":
    sys.exit(main())
