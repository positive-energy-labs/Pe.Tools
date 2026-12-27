"""Stage 3 live Windows Revit acceptance proof for Pe.Tools on Pe.Revit.Sdk 2.0.0-cleanroom.20."""
import hashlib
import json
import os
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile
import time

ROOT = Path(__file__).resolve().parents[2]
GEN_CS = ROOT / "dotnet" / "Pe.App.Generation" / "PeAppGeneration.cs"
PE_APP_CSPROJ = ROOT / "dotnet" / "Pe.App" / "Pe.App.csproj"
PE_GEN_CSPROJ = ROOT / "dotnet" / "Pe.App.Generation" / "Pe.App.Generation.csproj"
PE_TESTS_CSPROJ = ROOT / "dotnet" / "Pe.Revit.Tests" / "Pe.Revit.Tests.csproj"


def resolve_args(args):
    args = [str(a) for a in args]
    if os.name != "nt" or not args:
        return args
    resolved = shutil.which(args[0])
    if resolved and Path(resolved).suffix.lower() in {".cmd", ".bat"}:
        return ["cmd.exe", "/d", "/c", resolved, *args[1:]]
    return [resolved or args[0], *args[1:]]


def run(args, *, cwd=ROOT, env=None, check=True, timeout=300):
    proc = subprocess.run(
        resolve_args(args),
        cwd=str(cwd),
        env=env,
        capture_output=True,
        text=True,
        encoding="utf-8",
        errors="replace",
        timeout=timeout,
    )
    if check and proc.returncode != 0:
        raise RuntimeError(
            f"Command failed (exit {proc.returncode}): {' '.join(map(str, args))}\n"
            f"STDOUT:\n{proc.stdout[-3000:]}\nSTDERR:\n{proc.stderr[-2000:]}"
        )
    return proc


def run_json(args, *, cwd=ROOT, env=None, check=True, timeout=300):
    proc = run(args, cwd=cwd, env=env, check=check, timeout=timeout)
    text = proc.stdout.strip()
    if not text:
        raise RuntimeError(f"Empty JSON output from: {' '.join(map(str, args))}\nSTDERR:\n{proc.stderr}")
    for line in reversed(text.splitlines()):
        stripped = line.strip()
        if stripped.startswith("{") or stripped.startswith("["):
            try:
                return json.loads(stripped), proc
            except json.JSONDecodeError:
                pass
    try:
        return json.loads(text), proc
    except json.JSONDecodeError as exc:
        raise RuntimeError(
            f"Could not parse JSON from: {' '.join(map(str, args))}\nSTDOUT:\n{text[-2500:]}"
        ) from exc


def pe_revit(*args, state_root=None, check=True, timeout=300):
    cmd = ["dotnet", "tool", "run", "pe-revit", "--", *args]
    if state_root is not None:
        cmd.extend(["--state-root", str(state_root)])
    return run_json(cmd, check=check, timeout=timeout)


def snapshot_dir_sha256(root: Path) -> dict[str, str]:
    result = {}
    if not root.is_dir():
        return result
    for path in sorted(root.rglob("*")):
        if path.is_file():
            rel = path.relative_to(root).as_posix()
            result[rel] = hashlib.sha256(path.read_bytes()).hexdigest()
    return result


def list_pids(image_filter: str) -> set[int]:
    script = (
        f"Get-CimInstance Win32_Process | Where-Object {{ $_.Name -like '{image_filter}' }} "
        "| Select-Object -ExpandProperty ProcessId"
    )
    proc = run(["powershell.exe", "-NoProfile", "-Command", script], check=False, timeout=30)
    pids = set()
    for line in proc.stdout.splitlines():
        line = line.strip()
        if line.isdigit():
            pids.add(int(line))
    return pids


def list_badge_pids() -> set[int]:
    script = (
        "Get-CimInstance Win32_Process | Where-Object { "
        "$_.CommandLine -and ($_.CommandLine -match '\\bbadge\\b' -and $_.CommandLine -match '--follow') "
        "} | Select-Object -ExpandProperty ProcessId"
    )
    proc = run(["powershell.exe", "-NoProfile", "-Command", script], check=False, timeout=30)
    pids = set()
    for line in proc.stdout.splitlines():
        line = line.strip()
        if line.isdigit():
            pids.add(int(line))
    return pids


def pid_alive(pid: int) -> bool:
    proc = run(
        ["powershell.exe", "-NoProfile", "-Command", f"if (Get-Process -Id {pid} -ErrorAction SilentlyContinue) {{ 'ALIVE' }}"],
        check=False,
        timeout=15,
    )
    return "ALIVE" in proc.stdout


def kill_pid(pid: int) -> None:
    run(["taskkill.exe", "/F", "/PID", str(pid)], check=False, timeout=15)


def assert_no_nonce(obj, label: str) -> None:
    raw = json.dumps(obj)
    if '"nonce":' in raw.lower():
        parsed = json.loads(raw)
        def walk(node, path="$"):
            if isinstance(node, dict):
                for k, v in node.items():
                    if k.lower() == "nonce" and v not in (None, ""):
                        raise AssertionError(f"{label}: non-empty nonce leaked at {path}.{k}")
                    walk(v, f"{path}.{k}")
            elif isinstance(node, list):
                for idx, item in enumerate(node):
                    walk(item, f"{path}[{idx}]")
        walk(parsed)


def find_pe_app_out(config: str, tfm: str) -> Path:
    candidates = [
        ROOT / "dotnet" / "Pe.App" / "bin" / config / tfm,
        ROOT / ".artifacts" / "bin" / "Pe.App" / config / tfm,
    ]
    for c in candidates:
        if (c / "Pe.App.dll").is_file():
            return c
    raise FileNotFoundError(f"Pe.App.dll not found for {config}/{tfm} in {candidates}")


def run_shared_editing_node_proof(launch_id: str, state_root: Path) -> dict:
    host_dir = ROOT / "ts" / "apps" / "host"
    probe_path = host_dir / ".stage3-live-proof.tmp.ts"
    script = r"""
import { RevitAgentClient, interpretOpOutcome } from "@pe/revit-client";
import { evidenceFor } from "../../packages/host-core/src/journal/cell-proof.ts";
import { randomUUID } from "node:crypto";

const launchId = process.env.PE_PROOF_LAUNCH_ID!;
const stateRoot = process.env.PE_PROOF_STATE_ROOT!;

async function main() {
  const client = RevitAgentClient.fromLaunch(launchId, "Pe.Tools", {
    cliBinary: "dotnet",
    cliPrefixArgs: ["tool", "run", "pe-revit", "--"],
    stateRoot,
    expectedProductId: "Pe.Tools",
    defaultTimeoutMs: 60_000,
  });
  try {
    const status = await client.getStatus();
    if (!status.isApiReady || status.productId !== "Pe.Tools") {
      throw new Error(`Unexpected agent status: ${JSON.stringify(status)}`);
    }
    const genStatus = await client.getGenerationStatus();
    const opened = await client.openDocument({ createNew: true, activate: true });
    const docs = await client.listDocs();
    const doc = docs.documents.find((d) => d.key.id === opened.key.id) ?? opened;
    const beforeFence = doc.fence;
    const beforeRev = beforeFence.revisionSequence;

    const ctxRes = await client.invokeOp({
      requestId: randomUUID(),
      opName: "revit.context.summary",
      expectedFence: beforeFence,
      input: {},
      metadata: { via: "stage3-shared-proof" },
    });
    const ctxInterpreted = interpretOpOutcome(ctxRes);
    if (ctxInterpreted.kind !== "committed" || !ctxInterpreted.result) {
      throw new Error(`revit.context.summary failed: ${JSON.stringify(ctxRes)}`);
    }
    const ctxPayload = ctxInterpreted.result as Record<string, any>;
    const targetElementId: number | undefined = ctxPayload.activeView?.handle?.elementId;
    const targetParamName = "Title on Sheet";
    const targetNewValue = "Stage3 Live Shared Proof";
    if (!targetElementId) {
      throw new Error(`Missing activeView.handle.elementId in context summary: ${JSON.stringify(ctxPayload)}`);
    }

    const detailBody = {
      edits: [{ elementId: targetElementId, parameterName: targetParamName, value: targetNewValue }],
      dryRun: true,
      expectedDocumentKey: doc.key.id,
    };
    const detailEnv = await client.invokeOp({
      requestId: randomUUID(),
      opName: "revit.detail.parameter-values",
      expectedFence: beforeFence,
      input: detailBody,
      metadata: { via: "stage3-shared-proof" },
    });
    const detailInterpreted = interpretOpOutcome(detailEnv);
    if (detailInterpreted.kind !== "committed" || !detailInterpreted.result) {
      throw new Error(`revit.detail.parameter-values failed: ${JSON.stringify(detailEnv)}`);
    }
    const detailData = detailInterpreted.result as Record<string, any>;
    const currentTarget = detailData.results?.[0]?.current;
    if (!currentTarget) {
      throw new Error(`Missing current target from detail: ${JSON.stringify(detailData)}`);
    }

    const applyInput = {
      edits: [
        {
          elementId: targetElementId,
          parameterId: currentTarget.parameterId,
          value: targetNewValue,
          expected: currentTarget,
        },
        {
          elementId: targetElementId,
          parameterName: "__PeStage3NonExistentParam__",
          value: "ShouldBeRefused",
        },
      ],
      dryRun: false,
      atomic: false,
      expectedDocumentKey: doc.key.id,
    };
    const applyEnv = await client.invokeOp({
      requestId: randomUUID(),
      opName: "revit.apply.parameter-values",
      expectedFence: beforeFence,
      input: applyInput,
      metadata: {
        via: "stage3-shared-proof",
        changeRevision: beforeRev,
      },
    });
    const applyOutcome = interpretOpOutcome(applyEnv);
    if (applyOutcome.kind !== "committed" || !applyOutcome.result) {
      throw new Error(`Expected committed partial refusal envelope, got: ${JSON.stringify(applyEnv)}`);
    }
    const applyResult = applyOutcome.result;
    const proofFn = evidenceFor({
      key: "revit.apply.parameter-values",
      input: applyInput,
      result: applyResult,
    });
    const cell0 = proofFn({ parameter: 0 });
    const cell1 = proofFn({ parameter: 1 });
    if (cell0 !== "committed" || cell1 !== "refused") {
      throw new Error(`cell-proof.ts mismatch: cell0=${cell0}, cell1=${cell1}, result=${JSON.stringify(applyResult)}`);
    }

    const meta = applyOutcome.metadata as Record<string, any> | null;
    const afterRevision = meta?.nativeEvidence?.after?.revision ?? meta?.nativeEvidence?.revision ?? null;

    const docsAfter = await client.listDocs();
    const docAfter = docsAfter.documents.find((d) => d.key.id === doc.key.id);
    if (!docAfter || docAfter.fence.revisionSequence <= beforeRev) {
      throw new Error(`Expected revision advance: before=${beforeRev}, after=${JSON.stringify(docAfter?.fence)}`);
    }
    const readbackEnv = await client.invokeOp({
      requestId: randomUUID(),
      opName: "revit.detail.parameter-values",
      expectedFence: docAfter.fence,
      input: detailBody,
      metadata: { via: "stage3-shared-proof" },
    });
    const readbackInterpreted = interpretOpOutcome(readbackEnv);
    if (readbackInterpreted.kind !== "committed" || !readbackInterpreted.result) {
      throw new Error(`Independent readback failed: ${JSON.stringify(readbackEnv)}`);
    }
    const readbackData = readbackInterpreted.result as Record<string, any>;
    const observedValue = readbackData.results?.[0]?.current?.rawValue ?? readbackData.results?.[0]?.current?.displayValue;
    if (observedValue !== targetNewValue) {
      throw new Error(`Independent readback mismatch: expected '${targetNewValue}', got ${JSON.stringify(observedValue)}`);
    }

    let staleEnv;
    try {
      staleEnv = await client.invokeOp({
        requestId: randomUUID(),
        opName: "revit.detail.parameter-values",
        expectedFence: beforeFence,
        input: detailBody,
        metadata: { via: "stage3-shared-proof" },
      });
    } catch (err: any) {
      staleEnv = err?.opEnvelope;
      if (!staleEnv) throw err;
    }
    const staleOutcome = interpretOpOutcome(staleEnv);
    if (staleOutcome.kind !== "refused_pre_effect" || staleOutcome.error?.code !== "DOC_FENCE_MISMATCH") {
      throw new Error(`Expected refused_pre_effect DOC_FENCE_MISMATCH on stale fence, got: ${JSON.stringify(staleOutcome)}`);
    }

    console.log(JSON.stringify({
      ok: true,
      productId: status.productId,
      pipeName: status.pipeName,
      runtimeTfm: status.runtimeTfm,
      genMode: genStatus.mode,
      genCurrent: genStatus.currentGeneration,
      targetElementId,
      targetParamName,
      beforeRev,
      afterRev: docAfter.fence.revisionSequence,
      nativeEvidenceAfterRev: afterRevision,
      cell0,
      cell1,
      readbackValue: observedValue,
      staleRefusalCode: staleOutcome.error?.code,
    }));
  } finally {
    await client.close();
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
"""
    probe_path.write_text(script, encoding="utf-8")
    try:
        env = {
            **os.environ,
            "PE_PROOF_LAUNCH_ID": launch_id,
            "PE_PROOF_STATE_ROOT": str(state_root),
        }
        res, _ = run_json(
            ["pnpm", "exec", "tsx", str(probe_path)],
            cwd=host_dir,
            env=env,
            timeout=180,
        )
        return res
    finally:
        probe_path.unlink(missing_ok=True)


def dump_alc_gcroots(pid: int, tmp_root: Path) -> None:
    if not pid:
        return
    dump_path = tmp_root / f"revit-{pid}-alc-pin.dmp"
    print(f"=== COLLECTING GCROOT DIAGNOSTIC DUMP FOR PID {pid} ===", flush=True)
    col = run(
        ["dotnet-dump", "collect", "-p", str(pid), "--type", "Heap", "-o", str(dump_path)],
        check=False,
        timeout=180,
    )
    print(f"dotnet-dump collect exit={col.returncode}\n{col.stdout[-1500:]}\n{col.stderr[-1000:]}", flush=True)
    if col.returncode != 0 or not dump_path.is_file():
        return
    try:
        heap = run(
            [
                "dotnet-dump", "analyze", str(dump_path),
                "-c", "dumpheap -type ShadowAssemblyLoadContext -short",
                "-c", "dumpheap -type LoaderAllocator -short",
                "-c", "exit",
            ],
            check=False,
            timeout=180,
        )
        print(f"=== DUMPHEAP ===\n{heap.stdout[-3000:]}", flush=True)
        addrs = []
        for line in heap.stdout.splitlines():
            tok = line.strip()
            if len(tok) >= 8 and all(c in "0123456789abcdefABCDEF" for c in tok):
                if tok not in addrs:
                    addrs.append(tok)
        if addrs:
            for addr in [addrs[0], addrs[2]] if len(addrs) >= 3 else addrs[:2]:
                roots = run(
                    ["dotnet-dump", "analyze", str(dump_path), "-c", f"do {addr}", "-c", f"gcroot {addr}", "-c", "exit"],
                    check=False,
                    timeout=180,
                )
                print(f"=== GCROOT {addr} ===\n{roots.stdout[:12000]}\n{roots.stderr[-1000:]}", flush=True)
    finally:
        dump_path.unlink(missing_ok=True)


def dump_boot_diagnostics(state_root: Path) -> None:
    print("=== BOOT DIAGNOSTICS DUMP ===", flush=True)
    for diag in sorted(state_root.rglob("*.json")):
        if "diagnostics" in diag.parts or diag.name.endswith(".ready.json") or diag.name.endswith(".intent.json"):
            try:
                print(f"--- {diag.relative_to(state_root)} ---\n{diag.read_text(encoding='utf-8', errors='replace')[:3000]}", flush=True)
            except Exception:
                pass
    for jrn in sorted(state_root.rglob("journal*.txt")):
        try:
            lines = jrn.read_text(encoding="utf-8", errors="replace").splitlines()
            hits = [
                f"{i + 1}: {ln}"
                for i, ln in enumerate(lines)
                if any(k in ln for k in ("PeTools", "Pe.App", "PeApp", "API_ERROR", "Exception", "ExternalApplication", "Failed", "Error", "AddIn", "TaskDialog", "generation"))
            ]
            print(f"--- {jrn.relative_to(state_root)} ({len(lines)} lines, {len(hits)} hits) ---", flush=True)
            for h in hits[-60:]:
                print(h, flush=True)
        except Exception:
            pass
    for log_file in sorted(ROOT.glob(".artifacts/**/revit-app*.log")):
        try:
            print(f"--- {log_file.relative_to(ROOT)} ---\n{log_file.read_text(encoding='utf-8', errors='replace')[-3000:]}", flush=True)
        except Exception:
            pass


def main() -> int:
    appdata_addins = Path(os.environ["APPDATA"]) / "Autodesk" / "Revit" / "Addins"
    addins_before = snapshot_dir_sha256(appdata_addins)
    revits_before = list_pids("Revit.exe")
    badges_before = list_badge_pids()
    print(f"[preflight] addins={len(addins_before)} revits_before={sorted(revits_before)} badges_before={sorted(badges_before)}", flush=True)

    tmp_root = Path(tempfile.mkdtemp(prefix="pe-stage3-proof-"))
    state_root = tmp_root / "state"
    state_root.mkdir(parents=True, exist_ok=True)
    started_launches: list[str] = []
    manual_pids: list[int] = []
    orig_gen_cs = GEN_CS.read_text(encoding="utf-8")
    report: dict = {"steps": {}}

    try:
        print("[setup] staging @pe/revit-client, pnpm install, dotnet tool restore...", flush=True)
        run([sys.executable, "tools/workstation.py", "stage-npm-client"])
        run(["pnpm", "--dir", "ts", "install", "--frozen-lockfile", "--prefer-offline"])
        run(["dotnet", "tool", "restore", "--configfile", os.environ["RestoreConfigFile"]] if "RestoreConfigFile" in os.environ else ["dotnet", "tool", "restore"])

        print("[build] building Pe.App (R26 net10.0 + R24 net48) and Pe.Revit.Tests (R26 net10.0)...", flush=True)
        run(["dotnet", "build", str(PE_APP_CSPROJ), "-c", "Debug.R26", "-p:PeRevitClr=net10.0", "-v:q", "-nologo"])
        run(["dotnet", "build", str(PE_GEN_CSPROJ), "-c", "Debug.R26", "-p:PeRevitClr=net10.0", "-v:q", "-nologo"])
        run(["dotnet", "build", str(PE_TESTS_CSPROJ), "-c", "Debug.R26", "-p:PeRevitClr=net10.0", "-v:q", "-nologo"])
        run(["dotnet", "build", str(PE_APP_CSPROJ), "-c", "Debug.R24", "-v:q", "-nologo"])

        r24_out = find_pe_app_out("Debug.R24", "net48")
        r26_out = find_pe_app_out("Debug.R26", "net10.0-windows")
        print(f"[build] r26_out={r26_out} r24_out={r24_out}", flush=True)
        assert (r26_out / "generation" / "Pe.App.Generation.dll").is_file(), "Missing generation/Pe.App.Generation.dll"
        assert not (r26_out / "Pe.Revit.Global.dll").is_file(), "Pe.Revit.Global.dll leaked into Shell output dir!"

        print("[dev-sign] signing R24 net48 binaries...", flush=True)
        pe_revit("dev-sign", "--create-cert", "--ensure-trust", "--path", str(r24_out), "--json")

        # --- PROOF 1A: Dev R2026.5 net10.0 launch + Named Pipe agent.status ---
        print("[proof 1A] starting Pe.App dev session on R2026.5 net10.0...", flush=True)
        r26_launch_id = f"s3-r26-{int(time.time())}"
        try:
            start_res, _ = pe_revit(
                "session", "start",
                "--project", str(PE_APP_CSPROJ),
                "--year", "2026",
                "--configuration", "Debug.R26",
                "--launch-id", r26_launch_id,
                "--timeout-sec", "90",
                "--background",
                "--json",
                state_root=state_root,
                timeout=180,
            )
        except Exception:
            dump_boot_diagnostics(state_root)
            raise
        started_launches.append(r26_launch_id)
        assert_no_nonce(start_res, "r26 session start")
        status_res, _ = pe_revit("session", "status", "--launch", r26_launch_id, "--json", state_root=state_root)
        assert_no_nonce(status_res, "r26 session status")
        r26_pid = (
            status_res.get("session", {}).get("process", {}).get("pid")
            or status_res.get("process", {}).get("pid")
            or start_res.get("session", {}).get("process", {}).get("pid")
            or start_res.get("process", {}).get("pid")
        )
        print(f"[proof 1A] PASS: launch={r26_launch_id} pid={r26_pid}", flush=True)
        report["steps"]["proof1A_dev_r26"] = {"launchId": r26_launch_id, "pid": r26_pid, "status": status_res}

        # --- PROOF 4: Live Shared-Editing Proof (stdio serve + interpretOpOutcome + cell-proof.ts) ---
        print("[proof 4] running live shared-editing proof (Node stdio serve <-> Pe.App)...", flush=True)
        shared_res = run_shared_editing_node_proof(r26_launch_id, state_root)
        assert shared_res.get("ok") is True
        print(f"[proof 4] PASS: {json.dumps(shared_res)}", flush=True)
        report["steps"]["proof4_shared_editing"] = shared_res

        # --- PROOF 2: Real Pe.App Collectible-ALC Live Reload (g1 -> g2 -> g3) ---
        print("[proof 2] editing PeAppGeneration.cs and hot-reloading g1 -> g2...", flush=True)
        assert 'public string Revision => "1";' in orig_gen_cs
        marker_hook = (
            '        host.Catalog.Register(new Stage3ReloadProbeHandler("stage3-live-gen2"));\n'
            '        this._ownerToken = PeAppShell.ClaimGenerationOwnership();'
        )
        probe_class = (
            '\ninternal sealed class Stage3ReloadProbeHandler(string marker) : Pe.Revit.Public.Operations.IPeOperationHandler {\n'
            '    public Pe.Revit.Public.Operations.PeOperationDescriptor Descriptor { get; } = new(\n'
            '        "pe.stage3.reload-probe", Pe.Revit.Public.Wire.EffectClass.ReadOnly, "Stage 3 live reload probe");\n'
            '    public Pe.Revit.Public.Operations.PeOperationOutcome Execute(Pe.Revit.Public.Operations.IPeOperationContext context) =>\n'
            '        Pe.Revit.Public.Operations.PeOperationOutcome.Committed(\n'
            '            "{\\"marker\\":\\"" + marker + "\\",\\"gen\\":2}", Pe.Revit.Public.Wire.EffectKnowledge.None);\n'
            '}\n'
        )
        edited_gen_cs = orig_gen_cs.replace(
            'public string Revision => "1";',
            'public string Revision => "stage3-live-gen2";',
            1,
        ).replace(
            '        this._ownerToken = PeAppShell.ClaimGenerationOwnership();',
            marker_hook,
            1,
        ) + probe_class
        GEN_CS.write_text(edited_gen_cs, encoding="utf-8")

        hr1, _ = pe_revit(
            "session", "hr",
            "--launch", r26_launch_id,
            "--project", str(PE_GEN_CSPROJ),
            "--configuration", "Debug.R26",
            "--json",
            state_root=state_root,
            check=False,
            timeout=240,
        )
        rr1 = hr1.get("reloadResult") or {}
        print(f"[proof 2] g1->g2 hr result: {json.dumps(hr1)}", flush=True)
        proof2_failed_msg = None
        if not rr1.get("oldAlcCollected"):
            dump_alc_gcroots(r26_pid, tmp_root)
        if os.environ.get("PE_STAGE3_DIAG_CONTINUE") == "1" and not (hr1.get("applied") is True and rr1.get("oldAlcCollected") is True):
            proof2_failed_msg = f"g1->g2 reload remained pinned: {rr1.get('diagnostic')}"
            print(f"[proof 2] FAIL (continuing for full matrix diagnostics): {proof2_failed_msg}", flush=True)
            GEN_CS.write_text(orig_gen_cs, encoding="utf-8")
            report["steps"]["proof2_collectible_alc_reload"] = {"ok": False, "g1_to_g2": hr1}
        else:
            assert hr1.get("applied") is True, f"g1->g2 reload failed: {hr1}"
            assert hr1.get("restarted") is False, f"g1->g2 unexpectedly restarted: {hr1}"
            assert rr1.get("retirementVerified") is True, f"g1 retirement not verified: {rr1}"
            assert rr1.get("oldAlcCollected") is True, f"g1 ALC remained pinned! {rr1}"
            assert rr1.get("oldAssemblyCollected") is True, f"g1 Assembly remained pinned! {rr1}"
            assert rr1.get("shadowFilesTotal", 0) > 0 and rr1.get("shadowFilesDeleted") == rr1.get("shadowFilesTotal"), f"Shadow DLLs not deleted: {rr1}"

            probe_res, _ = pe_revit(
                "ops", "invoke",
                "--launch", r26_launch_id,
                "--op", "pe.stage3.reload-probe",
                "--input", "{}",
                "--json",
                state_root=state_root,
            )
            print(f"[proof 2] live g2 probe op result: {json.dumps(probe_res)}", flush=True)
            assert "stage3-live-gen2" in json.dumps(probe_res), f"Updated g2 behavior did not execute live: {probe_res}"

            GEN_CS.write_text(orig_gen_cs, encoding="utf-8")
            hr2, _ = pe_revit(
                "session", "hr",
                "--launch", r26_launch_id,
                "--project", str(PE_GEN_CSPROJ),
                "--configuration", "Debug.R26",
                "--json",
                state_root=state_root,
                check=False,
                timeout=240,
            )
            rr2 = hr2.get("reloadResult") or {}
            print(f"[proof 2] g2->g3 hr result: {json.dumps(hr2)}", flush=True)
            assert hr2.get("applied") is True and rr2.get("oldAlcCollected") is True and rr2.get("oldAssemblyCollected") is True
            assert rr2.get("shadowFilesDeleted") == rr2.get("shadowFilesTotal")
            report["steps"]["proof2_collectible_alc_reload"] = {"ok": True, "g1_to_g2": hr1, "g2_probe": probe_res, "g2_to_g3": hr2}

        # --- PROOF 3: Live pe-revit test STA NUnit on R2026.5 net10.0 ---
        print("[proof 3] running live STA NUnit Pe.Revit.Tests on R2026.5 net10.0...", flush=True)
        test_reports = {}
        for pattern in ["*BridgeDocumentWireTests*", "*OpenDocumentIdentityTests*", "*ReviewedStepChainProofTests*"]:
            tres, _ = pe_revit(
                "test",
                "--attach",
                "--no-hr",
                "--no-build",
                "--launch", r26_launch_id,
                "--project", str(PE_TESTS_CSPROJ),
                "--configuration", "Debug.R26",
                "--match", pattern,
                "--json",
                state_root=state_root,
                timeout=240,
            )
            print(f"[proof 3] {pattern}: {json.dumps(tres)}", flush=True)
            tr = tres.get("testResult") or tres
            assert tr.get("failed", 1) == 0 and tr.get("passed", 0) > 0, f"Test {pattern} failed: {tres}"
            test_reports[pattern] = {"passed": tr.get("passed"), "failed": tr.get("failed"), "durationMs": tr.get("durationMs")}
        report["steps"]["proof3_in_revit_tests_r26"] = test_reports

        # Stop R2026 dev session cleanly
        stop26, _ = pe_revit(
            "session", "stop", "--launch", r26_launch_id, "--unsaved", "discard", "--json",
            state_root=state_root,
        )
        started_launches.remove(r26_launch_id)
        print(f"[proof 1A] stopped r26 dev session: {json.dumps(stop26)}", flush=True)

        # --- PROOF 1B: Installed-activation + user-owned custody refusal on R2026.5 ---
        print("[proof 1B] staging installed layout and launching user-owned Revit 2026...", flush=True)
        install_root = tmp_root / "installed-pe-tools"
        install_addin_dir = install_root / "addins" / "PeTools" / "2026"
        shutil.copytree(r26_out, install_addin_dir)
        pe_revit("dev-sign", "--create-cert", "--ensure-trust", "--path", str(install_addin_dir), "--json")
        (install_root / "product.install.json").write_text(
            json.dumps({"product": "Pe.Tools", "version": "0.7.54", "lane": "installed", "buildStamp": "stage3-installed-proof"}),
            encoding="utf-8",
        )
        journal_dir = tmp_root / "user-owned-journal"
        journal_dir.mkdir(parents=True, exist_ok=True)
        (journal_dir / "AddInsSettings.json").write_text(
            '{"DisableAllAddIns":false,"AddInItemSettings":[]}',
            encoding="utf-8",
        )
        (journal_dir / "journal.0000.txt").write_text(
            "' Build: 2026\r\nDim Jrn\r\nSet Jrn = CrsJournalScript\r\n",
            encoding="utf-8",
        )
        addin_xml = (
            '<?xml version="1.0" encoding="utf-8"?>\n'
            '<RevitAddIns>\n'
            '  <AddIn Type="Application">\n'
            '    <Name>Pe.App</Name>\n'
            f'    <Assembly>{install_addin_dir / "Pe.App.dll"}</Assembly>\n'
            '    <AddInId>43B12CEC-8FCF-4E33-AF86-904DCF056087</AddInId>\n'
            '    <FullClassName>Pe.App.PeToolsRevitApplication</FullClassName>\n'
            '    <VendorId>PE</VendorId>\n'
            '    <VendorDescription>Positive Energy</VendorDescription>\n'
            '    <AllowLoadingIntoExistingSession>No</AllowLoadingIntoExistingSession>\n'
            '  </AddIn>\n'
            '  <ManifestSettings>\n'
            '    <UseRevitContext>False</UseRevitContext>\n'
            '    <ContextName>Pe.Tools</ContextName>\n'
            '  </ManifestSettings>\n'
            '</RevitAddIns>\n'
        )
        (journal_dir / "00_PeTools.addin").write_text(addin_xml, encoding="utf-8")
        revit26_exe = Path(r"C:\Program Files\Autodesk\Revit 2026\Revit.exe")
        user_env = {
            **os.environ,
            "PE_REVIT_DISABLE_BADGE": "1",
        }
        user_env.pop("PE_REVIT_INTENT_DIR", None)
        user_env.pop("PE_REVIT_STATE_ROOT", None)
        user_proc = subprocess.Popen(
            [str(revit26_exe), str(journal_dir / "journal.0000.txt")],
            cwd=str(journal_dir),
            env=user_env,
        )
        manual_pids.append(user_proc.pid)
        user_session = None
        deadline = time.time() + 180
        while time.time() < deadline:
            listed, _ = pe_revit("session", "list", "--json")
            sessions = listed if isinstance(listed, list) else listed.get("sessions", [])
            for s in sessions:
                if s.get("process", {}).get("pid") == user_proc.pid:
                    user_session = s
                    break
            if user_session is not None:
                break
            time.sleep(2)
        if user_session is None:
            dump_boot_diagnostics(journal_dir)
            fault_txt = Path(tempfile.gettempdir()) / "Pe.Tools-startup-fault.txt"
            if fault_txt.is_file():
                print(f"--- Pe.Tools-startup-fault.txt ---\n{fault_txt.read_text(encoding='utf-8', errors='replace')}", flush=True)
        assert user_session is not None, f"User-owned Revit PID {user_proc.pid} did not auto-activate!"
        assert_no_nonce(user_session, "user-owned session list")
        user_launch_id = user_session["launchId"]
        assert user_session.get("custody") == "user_owned", f"Expected custody=user_owned, got {user_session}"
        refused_stop, refused_proc = pe_revit(
            "session", "stop", "--launch", user_launch_id, "--json",
            check=False,
        )
        print(f"[proof 1B] user-owned stop refusal (exit={refused_proc.returncode}): {json.dumps(refused_stop)}", flush=True)
        assert refused_proc.returncode != 0, f"session stop MUST refuse user-owned Revit! {refused_stop}"
        assert "USER_OWNED_SESSION" in (json.dumps(refused_stop) + refused_proc.stderr), f"Missing USER_OWNED_SESSION: {refused_stop} {refused_proc.stderr}"
        assert pid_alive(user_proc.pid), "User-owned Revit was killed despite refusal!"
        kill_pid(user_proc.pid)
        user_proc.wait(timeout=30)
        manual_pids.remove(user_proc.pid)
        default_session_file = Path(os.environ["LOCALAPPDATA"]) / "Pe.Revit.Sdk" / "sessions" / f"{user_launch_id}.json"
        default_session_file.unlink(missing_ok=True)
        default_receipt_file = Path(os.environ["LOCALAPPDATA"]) / "Pe.Revit.Sdk" / "sessions" / "user-receipts" / f"{user_launch_id}.PeTools.ready.json"
        default_receipt_file.unlink(missing_ok=True)
        report["steps"]["proof1B_user_owned_custody"] = {
            "launchId": user_launch_id,
            "pid": user_proc.pid,
            "custody": user_session.get("custody"),
            "installedRoot": user_session.get("installedRoot"),
            "stopRefusalExit": refused_proc.returncode,
            "stopRefusal": refused_stop,
        }

        # --- PROOF 1C: R2024 net48 launch + agent.status + restart-only HR refusal ---
        print("[proof 1C] starting Pe.App dev session on R2024 net48...", flush=True)
        r24_launch_id = f"s3-r24-{int(time.time())}"
        r24_start, _ = pe_revit(
            "session", "start",
            "--project", str(PE_APP_CSPROJ),
            "--year", "2024",
            "--configuration", "Debug.R24",
            "--launch-id", r24_launch_id,
            "--background",
            "--json",
            state_root=state_root,
            timeout=240,
        )
        started_launches.append(r24_launch_id)
        r24_status, _ = pe_revit("session", "status", "--launch", r24_launch_id, "--json", state_root=state_root)
        assert_no_nonce(r24_status, "r24 session status")
        r24_hr, _ = pe_revit(
            "session", "hr",
            "--launch", r24_launch_id,
            "--project", str(PE_GEN_CSPROJ),
            "--configuration", "Debug.R24",
            "--json",
            state_root=state_root,
            check=False,
        )
        print(f"[proof 1C] r24 status={json.dumps(r24_status)} hr={json.dumps(r24_hr)}", flush=True)
        assert r24_hr.get("restartRequired") is True, f"Expected R2024 net48 to report restartRequired=true: {r24_hr}"
        stop24, _ = pe_revit(
            "session", "stop", "--launch", r24_launch_id, "--unsaved", "discard", "--json",
            state_root=state_root,
        )
        started_launches.remove(r24_launch_id)
        report["steps"]["proof1C_dev_r24_net48"] = {
            "launchId": r24_launch_id,
            "status": r24_status,
            "hr": r24_hr,
            "stop": stop24,
        }

    finally:
        if GEN_CS.read_text(encoding="utf-8") != orig_gen_cs:
            GEN_CS.write_text(orig_gen_cs, encoding="utf-8")
        for lid in list(started_launches):
            try:
                pe_revit("session", "stop", "--launch", lid, "--unsaved", "discard", "--force", "--json", state_root=state_root, check=False)
            except Exception:
                pass
        for pid in list(manual_pids):
            kill_pid(pid)
        time.sleep(2)
        shutil.rmtree(tmp_root, ignore_errors=True)

    # --- PROOF 5: Clean Teardown Verification ---
    revits_after = list_pids("Revit.exe")
    badges_after = list_badge_pids()
    addins_after = snapshot_dir_sha256(appdata_addins)
    stray_revits = sorted(revits_after - revits_before)
    stray_badges = sorted(badges_after - badges_before)
    addins_identical = addins_before == addins_after

    summary = {
        "STRAY_REVITS": len(stray_revits),
        "STRAY_BADGES": len(stray_badges),
        "APPDATA_ADDINS_COUNT": len(addins_after),
        "APPDATA_ADDINS_IDENTICAL": addins_identical,
    }
    report["teardown"] = summary
    print(f"[proof 5] teardown={json.dumps(summary)}", flush=True)
    assert len(stray_revits) == 0, f"Stray Revit PIDs: {stray_revits}"
    assert len(stray_badges) == 0, f"Stray badge PIDs: {stray_badges}"
    assert addins_identical, "APPDATA Revit Addins mutated!"

    if proof2_failed_msg:
        print(f"STAGE3_LIVE_REVIT_PROOF_PARTIAL_FAIL_PROOF2: {proof2_failed_msg}", flush=True)
        return 2

    print("STAGE3_LIVE_REVIT_PROOF_PASS " + json.dumps(summary), flush=True)
    return 0


if __name__ == "__main__":
    sys.exit(main())
