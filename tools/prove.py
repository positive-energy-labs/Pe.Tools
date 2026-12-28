"""Unified Pe.Tools verification and proof entry point.

    python tools/prove.py fast                          Linux/portable gate: C# builds + Python tests + verify:land
    python tools/prove.py win-os                        Windows-only OS & launcher tests (windows-tests.ts, junctions, workstation)
    python tools/prove.py msi [--pack-only|--prove-only] Pack unsigned Pe.Tools.msi via `pe-revit package` and run sandbox proof
    python tools/prove.py revit                         Live Windows Revit R26 + R24 acceptance proof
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
import { RevitAgentClient, interpretOpOutcome } from "@pe/revit-client";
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
    if (cell0 !== "committed" || cell1 !== "refused") throw new Error(`cell-proof mismatch: ${cell0}/${cell1}`);
    const docAfter = (await client.listDocs()).documents.find((d) => d.key.id === doc.key.id);
    if (!docAfter || docAfter.fence.revisionSequence <= beforeRev) throw new Error(`Revision did not advance: ${beforeRev}`);
    const readback = await call("revit.detail.parameter-values", docAfter.fence, detailBody, detailMeta);
    const observed = (readback.result as any)?.results?.[0]?.current?.rawValue ?? (readback.result as any)?.results?.[0]?.current?.displayValue;
    if (readback.kind !== "committed" || observed !== "Stage3 Live Shared Proof") throw new Error(`Readback mismatch: ${observed}`);
    const stale = await call("revit.detail.parameter-values", beforeFence, detailBody, detailMeta);
    if (stale.kind !== "refused_pre_effect" || stale.error?.code !== "DOC_FENCE_MISMATCH") throw new Error(`Bad stale refusal: ${JSON.stringify(stale)}`);
    const savedPath = path.join(process.env.PE_PROOF_TMP_DIR!, "stage3-saved.rvt");
    const saved = await client.saveDocument({ documentKeyId: docAfter.key.id, mode: "save-as", targetPath: savedPath, overwrite: true, expectedFence: docAfter.fence });
    if (!saved.saved || !existsSync(savedPath)) throw new Error(`docs.save save-as failed: ${JSON.stringify(saved)}`);
    const syncRelinquishChecks: Record<string, string> = {};
    for (const [label, relinquishAll] of [["none", false], ["all", true]] as const) {
      const out = await call("docs.save", saved.document.fence, { documentKeyId: saved.document.key.id, mode: "sync-to-central", relinquishAll, expectedFence: saved.document.fence });
      if (out.kind !== "refused_pre_effect" || out.error?.code !== "INVALID_REQUEST") throw new Error(`Unexpected sync result for relinquishAll=${relinquishAll}: ${JSON.stringify(out)}`);
      syncRelinquishChecks[label] = out.error.code;
    }
    console.log(JSON.stringify({
      ok: true, productId: status.productId, pipeName: status.pipeName, runtimeTfm: status.runtimeTfm,
      genMode: genStatus.mode, genCurrent: genStatus.currentGeneration, beforeRev, afterRev: docAfter.fence.revisionSequence,
      cell0, cell1, readbackValue: observed, staleRefusalCode: stale.error.code, savedAs: saved.savedPath ?? savedPath, syncRelinquishChecks,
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
    run_step(["pnpm", "--dir", "ts", "verify" if verify_only else "verify:land"])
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


def prove_revit() -> int:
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

    try:
        run_capture([sys.executable, "tools/workstation.py", "stage-npm-client"])
        run_capture(["pnpm", "--dir", "ts", "install", "--frozen-lockfile", "--prefer-offline"])
        with_sdk = [sys.executable, "tools/workstation.py", "with-sdk-source", "--"]
        run_capture([*with_sdk, "dotnet", "tool", "restore"])
        for proj, cfg, extra in (
            (PE_APP_CSPROJ, "Debug.R26", ["-p:PeRevitClr=net10.0"]),
            (PE_GEN_CSPROJ, "Debug.R26", ["-p:PeRevitClr=net10.0"]),
            (PE_TESTS_CSPROJ, "Debug.R26", ["-p:PeRevitClr=net10.0"]),
            (PE_APP_CSPROJ, "Debug.R24", []),
        ):
            run_capture([*with_sdk, "dotnet", "build", str(proj), "-c", cfg, *extra, "-v:q", "-nologo"])

        r26_out, r24_out = _find_pe_app_out("Debug.R26", "net10.0-windows"), _find_pe_app_out("Debug.R24", "net48")
        assert (r26_out / "generation/Pe.App.Generation.dll").is_file() and not (r26_out / "Pe.Revit.Global.dll").is_file()
        _pe_revit("dev-sign", "--create-cert", "--ensure-trust", "--path", str(r24_out), "--json")

        r26_id = f"s3-r26-{int(time.time())}"
        start_res, _ = _pe_revit("session", "start", "--project", str(PE_APP_CSPROJ), "--year", "2026", "--configuration", "Debug.R26",
                                 "--launch-id", r26_id, "--timeout-sec", "90", "--background", "--json", state_root=state_root, timeout=180)
        started_launches.append(r26_id)
        status_res, _ = _pe_revit("session", "status", "--launch", r26_id, "--json", state_root=state_root)
        _assert_no_nonce((start_res, status_res), "r26 session")
        agent_status, _ = _pe_revit("agent", "status", "--launch", r26_id, "--product-id", "Pe.Tools", "--json", state_root=state_root)
        agent_ping, _ = _pe_revit("agent", "ping", "--launch", r26_id, "--product-id", "Pe.Tools", "--json", state_root=state_root)
        docs_list, _ = _pe_revit("docs", "list", "--launch", r26_id, "--product-id", "Pe.Tools", "--json", state_root=state_root)
        assert agent_status.get("isApiReady") is True and agent_status.get("productId") == "Pe.Tools" and agent_ping.get("ok") is True and isinstance(docs_list, dict)
        r26_pid = (status_res.get("session") or status_res).get("process", {}).get("pid")
        print(f"[proof 1] PASS launch={r26_id} pid={r26_pid} ping={agent_ping.get('ok')}", flush=True)

        host_dir = ROOT / "ts/apps/host"
        probe = host_dir / ".stage3-live-proof.tmp.ts"
        probe.write_text(SHARED_EDITING_SCRIPT, encoding="utf-8")
        try:
            shared_res, _ = run_json(
                ["pnpm", "exec", "tsx", str(probe)], cwd=host_dir, timeout=180,
                env={**os.environ, "PE_PROOF_LAUNCH_ID": r26_id, "PE_PROOF_STATE_ROOT": str(state_root), "PE_PROOF_TMP_DIR": str(tmp_root)},
            )
        finally:
            probe.unlink(missing_ok=True)
        assert shared_res.get("ok") is True
        print(f"[proof 3A] PASS {json.dumps(shared_res)}", flush=True)

        durable_req_id = f"stage3-durable-{r26_id}"
        durable_op, _ = _pe_revit("ops", "invoke", "--launch", r26_id, "--product-id", "Pe.Tools", "--request-id", durable_req_id,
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
        _assert_reload_clean("g1->g2", _pe_revit("session", "hr", "--launch", r26_id, "--project", str(PE_GEN_CSPROJ), "--configuration", "Debug.R26", "--json", state_root=state_root, timeout=240)[0])
        probe_res, _ = _pe_revit("ops", "invoke", "--launch", r26_id, "--product-id", "Pe.Tools", "--request-id", f"stage3-reload-probe-{r26_id}",
                                 "--op", "pe.stage3.reload-probe", "--input-json", "{}", "--json", state_root=state_root)
        assert "stage3-live-gen2" in json.dumps(probe_res)
        GEN_CS.write_text(orig_gen_cs, encoding="utf-8")
        _assert_reload_clean("g2->g3", _pe_revit("session", "hr", "--launch", r26_id, "--project", str(PE_GEN_CSPROJ), "--configuration", "Debug.R26", "--json", state_root=state_root, timeout=240)[0])

        for pattern in ("*BridgeDocumentWireTests*", "*OpenDocumentIdentityTests*", "*ReviewedStepChainProofTests*"):
            tres, _ = _pe_revit("test", "--attach", "--no-hr", "--no-build", "--launch", r26_id, "--project", str(PE_TESTS_CSPROJ),
                                "--configuration", "Debug.R26", "--match", pattern, "--json", state_root=state_root, timeout=240)
            tr = tres.get("testResult") or tres
            assert tr.get("failed", 1) == 0 and tr.get("passed", 0) > 0, f"Test {pattern} failed: {tres}"
            print(f"[proof 4] PASS {pattern} passed={tr.get('passed')} durationMs={tr.get('durationMs')}", flush=True)

        stop26, _ = _pe_revit("session", "stop", "--launch", r26_id, "--unsaved", "discard", "--json", state_root=state_root)
        started_launches.remove(r26_id)
        assert (stop26.get("processStop") or {}).get("confirmedDead") is True and not _pid_alive(r26_pid)

        for cmd in (("claims", "inspect"), ("claims", "reconcile"), ("ops", "get")):
            rec, _ = _pe_revit(*cmd, "--product-id", "Pe.Tools", "--request-id", durable_req_id, "--json", state_root=state_root)
            assert str((rec.get("terminal") or rec).get("verdict") or "").lower() == "committed", (cmd, rec)
        print(f"[proof 3B] PASS post-exit claim recovery req={durable_req_id}", flush=True)

        install_root = tmp_root / "installed-pe-tools"
        install_addin_dir = install_root / "addins/PeTools/2026"
        shutil.copytree(r26_out, install_addin_dir)
        _pe_revit("dev-sign", "--create-cert", "--ensure-trust", "--path", str(install_addin_dir), "--json")
        (install_root / "product.install.json").write_text(json.dumps({"product": "Pe.Tools", "version": "0.7.54", "lane": "installed"}), encoding="utf-8")
        jdir = tmp_root / "user-owned-journal"
        jdir.mkdir(parents=True, exist_ok=True)
        (jdir / "AddInsSettings.json").write_text('{"DisableAllAddIns":false,"AddInItemSettings":[]}', encoding="utf-8")
        (jdir / "journal.0000.txt").write_text("' Build: 2026\r\nDim Jrn\r\nSet Jrn = CrsJournalScript\r\n", encoding="utf-8")
        sdk_addin = next(install_addin_dir.glob("*.addin")).read_text(encoding="utf-8")
        (jdir / "00_PeTools.addin").write_text(sdk_addin.replace("<Assembly>Pe.App.dll</Assembly>", f"<Assembly>{install_addin_dir / 'Pe.App.dll'}</Assembly>"), encoding="utf-8")
        uenv = {k: v for k, v in os.environ.items() if k not in ("PE_REVIT_INTENT_DIR", "PE_REVIT_STATE_ROOT")} | {"PE_REVIT_DISABLE_BADGE": "1"}
        user_proc = subprocess.Popen([r"C:\Program Files\Autodesk\Revit 2026\Revit.exe", str(jdir / "journal.0000.txt")], cwd=str(jdir), env=uenv)
        manual_procs.append(user_proc)
        user_session, deadline = None, time.time() + 180
        while time.time() < deadline and user_session is None:
            listed, _ = _pe_revit("session", "list", "--json")
            rows = listed if isinstance(listed, list) else listed.get("sessions", [])
            user_session = next((s for s in rows if (s.get("process") or {}).get("pid") == user_proc.pid), None)
            if user_session is None:
                time.sleep(2)
        assert user_session is not None and user_session.get("custody") == "user-owned", user_session
        _assert_no_nonce(user_session, "user-owned session")
        user_lid = user_session["launchId"]
        refused, rproc = _pe_revit("session", "stop", "--launch", user_lid, "--json", check=False)
        assert rproc.returncode != 0 and "USER_OWNED_SESSION" in (json.dumps(refused) + rproc.stderr) and _pid_alive(user_proc.pid)
        user_proc.kill()
        user_proc.wait(timeout=30)
        manual_procs.remove(user_proc)
        for p in (default_sdk_root / "sessions" / f"{user_lid}.json", default_sdk_root / "sessions/user-receipts" / f"{user_lid}.PeTools.ready.json"):
            p.unlink(missing_ok=True)
        print(f"[proof 5] PASS user-owned refusal launch={user_lid} exit={rproc.returncode}", flush=True)

        r24_id = f"s3-r24-{int(time.time())}"
        _pe_revit("session", "start", "--project", str(PE_APP_CSPROJ), "--year", "2024", "--configuration", "Debug.R24",
                  "--launch-id", r24_id, "--timeout-sec", "90", "--background", "--json", state_root=state_root, timeout=240)
        started_launches.append(r24_id)
        _assert_no_nonce(_pe_revit("session", "status", "--launch", r24_id, "--json", state_root=state_root)[0], "r24 status")
        r24_hr, _ = _pe_revit("session", "hr", "--launch", r24_id, "--project", str(PE_GEN_CSPROJ), "--configuration", "Debug.R24",
                              "--json", state_root=state_root, check=False)
        assert r24_hr.get("restartRequired") is True, r24_hr
        _pe_revit("session", "stop", "--launch", r24_id, "--unsaved", "discard", "--json", state_root=state_root)
        started_launches.remove(r24_id)
        print(f"[proof 6] PASS r24 net48 restartRequired={r24_hr.get('restartRequired')}", flush=True)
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
    }
    print(f"[proof 7] teardown={json.dumps(summary)}", flush=True)
    assert summary["STRAY_REVITS"] == 0 and summary["STRAY_BADGES"] == 0 and summary["APPDATA_ADDINS_IDENTICAL"], (stray_revits, stray_badges)
    print("STAGE3_LIVE_REVIT_PROOF_PASS " + json.dumps(summary), flush=True)
    return 0


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    sub = parser.add_subparsers(dest="mode", required=True)
    p_fast = sub.add_parser("fast", help="Run Linux/portable verification (C# builds + Python tests + verify:land)")
    p_fast.add_argument("--verify-only", action="store_true", help="Run `pnpm --dir ts verify` instead of `verify:land`")
    sub.add_parser("win-os", help="Run Windows-only OS & launcher tests")
    p_msi = sub.add_parser("msi", help="Pack unsigned Pe.Tools.msi via `pe-revit package` and run sandbox proof")
    p_msi.add_argument("--pack-only", action="store_true", help="Only pack and collect receipts/SHA256SUMS")
    p_msi.add_argument("--prove-only", action="store_true", help="Only run Check.ps1 + Lifecycle.ps1 on an existing candidate")
    p_msi.add_argument("--candidate-dir", type=Path, default=None)
    p_msi.add_argument("--output", type=Path, default=None)
    p_msi.add_argument("--source-revision", default=None)
    sub.add_parser("revit", help="Run live Windows Revit R26 + R24 acceptance proof")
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
        return prove_revit()
    return 2


if __name__ == "__main__":
    sys.exit(main())
