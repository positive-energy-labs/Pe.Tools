"""Stage 3 live Windows Revit acceptance proof for Pe.Tools on Pe.Revit.Sdk 2.0.0-cleanroom."""
import csv, ctypes, hashlib, io, json, os, shutil, subprocess, sys, tempfile, time
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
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


def run(args, *, cwd=ROOT, env=None, check=True, timeout=300):
    args = [str(a) for a in args]
    if os.name == "nt" and args:
        resolved = shutil.which(args[0])
        args = ["cmd.exe", "/d", "/c", resolved, *args[1:]] if resolved and Path(resolved).suffix.lower() in {".cmd", ".bat"} else [resolved or args[0], *args[1:]]
    proc = subprocess.run(args, cwd=str(cwd), env=env, capture_output=True, text=True, encoding="utf-8", errors="replace", timeout=timeout)
    if check and proc.returncode != 0:
        raise RuntimeError(f"Command failed (exit {proc.returncode}): {' '.join(args)}\n{proc.stdout[-2500:]}\n{proc.stderr[-1500:]}")
    return proc


def run_json(args, *, cwd=ROOT, env=None, check=True, timeout=300):
    proc = run(args, cwd=cwd, env=env, check=check, timeout=timeout)
    text = proc.stdout.strip() or (proc.stderr.strip() if not check else "")
    for line in reversed(text.splitlines()):
        s = line.strip()
        if s.startswith(("{", "[")):
            try:
                return json.loads(s), proc
            except json.JSONDecodeError:
                pass
    return json.loads(text), proc


def pe_revit(*args, state_root=None, check=True, timeout=300):
    return run_json(["dotnet", "tool", "run", "pe-revit", "--", *args, *(["--state-root", str(state_root)] if state_root is not None else [])], check=check, timeout=timeout)


def snapshot_dir_sha256(root: Path) -> dict[str, str]:
    return {} if not root.is_dir() else {p.relative_to(root).as_posix(): hashlib.sha256(p.read_bytes()).hexdigest() for p in sorted(root.rglob("*")) if p.is_file()}


def list_revit_pids() -> set[int]:
    proc = run(["tasklist.exe", "/FO", "CSV", "/NH", "/FI", "IMAGENAME eq Revit.exe"], check=False, timeout=20)
    return {int(r[1]) for r in csv.reader(io.StringIO(proc.stdout)) if len(r) >= 2 and r[1].isdigit()}


def pid_alive(pid: int) -> bool:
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


def active_badge_pids(roots: list[Path]) -> set[int]:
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
                if isinstance(data, dict) and isinstance(data.get(key), int) and pid_alive(data[key]):
                    pids.add(data[key])
    return pids


def assert_no_nonce(obj, label: str) -> None:
    if isinstance(obj, dict):
        for k, v in obj.items():
            if k.lower() == "nonce" and v not in (None, ""):
                raise AssertionError(f"{label}: non-empty nonce leaked at {k}")
            assert_no_nonce(v, label)
    elif isinstance(obj, list):
        for item in obj:
            assert_no_nonce(item, label)


def find_pe_app_out(config: str, tfm: str) -> Path:
    for c in (ROOT / "dotnet/Pe.App/bin" / config / tfm, ROOT / ".artifacts/bin/Pe.App" / config / tfm):
        if (c / "Pe.App.dll").is_file():
            return c
    raise FileNotFoundError(f"Pe.App.dll not found for {config}/{tfm}")


def assert_reload_clean(label: str, hr: dict) -> None:
    rr = hr.get("reloadResult") or {}
    print(f"[proof 2] {label} hr result: {json.dumps(hr)}", flush=True)
    assert hr.get("applied") is True and hr.get("restarted") is False and rr.get("retirementVerified") is True, hr
    assert rr.get("oldAlcCollected") is True and rr.get("oldAssemblyCollected") is True, hr
    assert rr.get("shadowFilesTotal", 0) > 0 and rr.get("shadowFilesDeleted") == rr.get("shadowFilesTotal"), hr


def main() -> int:
    appdata_addins = Path(os.environ["APPDATA"]) / "Autodesk/Revit/Addins"
    default_sdk_root = Path(os.environ["LOCALAPPDATA"]) / "Pe.Revit.Sdk"
    addins_before, revits_before = snapshot_dir_sha256(appdata_addins), list_revit_pids()
    tmp_root = Path(tempfile.mkdtemp(prefix="pe-stage3-proof-"))
    state_root = tmp_root / "state"
    state_root.mkdir(parents=True, exist_ok=True)
    started_launches: list[str] = []
    manual_procs: list[subprocess.Popen] = []
    stray_badges: list[int] = []
    orig_gen_cs = GEN_CS.read_text(encoding="utf-8")

    try:
        run([sys.executable, "tools/workstation.py", "stage-npm-client"])
        run(["pnpm", "--dir", "ts", "install", "--frozen-lockfile", "--prefer-offline"])
        with_sdk = [sys.executable, "tools/workstation.py", "with-sdk-source", "--"]
        run([*with_sdk, "dotnet", "tool", "restore"])
        for proj, cfg, extra in (
            (PE_APP_CSPROJ, "Debug.R26", ["-p:PeRevitClr=net10.0"]),
            (PE_GEN_CSPROJ, "Debug.R26", ["-p:PeRevitClr=net10.0"]),
            (PE_TESTS_CSPROJ, "Debug.R26", ["-p:PeRevitClr=net10.0"]),
            (PE_APP_CSPROJ, "Debug.R24", []),
        ):
            run([*with_sdk, "dotnet", "build", str(proj), "-c", cfg, *extra, "-v:q", "-nologo"])

        r26_out, r24_out = find_pe_app_out("Debug.R26", "net10.0-windows"), find_pe_app_out("Debug.R24", "net48")
        assert (r26_out / "generation/Pe.App.Generation.dll").is_file() and not (r26_out / "Pe.Revit.Global.dll").is_file()
        pe_revit("dev-sign", "--create-cert", "--ensure-trust", "--path", str(r24_out), "--json")

        # 1. R2026.5 dev launch + Named Pipe agent status / ping / docs list
        r26_id = f"s3-r26-{int(time.time())}"
        start_res, _ = pe_revit("session", "start", "--project", str(PE_APP_CSPROJ), "--year", "2026", "--configuration", "Debug.R26",
                                "--launch-id", r26_id, "--timeout-sec", "90", "--background", "--json", state_root=state_root, timeout=180)
        started_launches.append(r26_id)
        status_res, _ = pe_revit("session", "status", "--launch", r26_id, "--json", state_root=state_root)
        assert_no_nonce((start_res, status_res), "r26 session")
        agent_status, _ = pe_revit("agent", "status", "--launch", r26_id, "--product-id", "Pe.Tools", "--json", state_root=state_root)
        agent_ping, _ = pe_revit("agent", "ping", "--launch", r26_id, "--product-id", "Pe.Tools", "--json", state_root=state_root)
        docs_list, _ = pe_revit("docs", "list", "--launch", r26_id, "--product-id", "Pe.Tools", "--json", state_root=state_root)
        assert agent_status.get("isApiReady") is True and agent_status.get("productId") == "Pe.Tools" and agent_ping.get("ok") is True and isinstance(docs_list, dict)
        r26_pid = (status_res.get("session") or status_res).get("process", {}).get("pid")
        print(f"[proof 1] PASS launch={r26_id} pid={r26_pid} ping={agent_ping.get('ok')}", flush=True)

        # 3A. Live shared-editing + docs.save (save-as + relinquishAll false/true)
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
        durable_op, _ = pe_revit("ops", "invoke", "--launch", r26_id, "--product-id", "Pe.Tools", "--request-id", durable_req_id,
                                 "--op", "revit.context.summary", "--input-json", "{}", "--json", state_root=state_root)
        assert str(durable_op.get("verdict") or "").lower() == "committed", durable_op

        # 2. Collectible-ALC live reload g1 -> g2 -> g3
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
        assert_reload_clean("g1->g2", pe_revit("session", "hr", "--launch", r26_id, "--project", str(PE_GEN_CSPROJ), "--configuration", "Debug.R26", "--json", state_root=state_root, timeout=240)[0])
        probe_res, _ = pe_revit("ops", "invoke", "--launch", r26_id, "--product-id", "Pe.Tools", "--request-id", f"stage3-reload-probe-{r26_id}",
                                "--op", "pe.stage3.reload-probe", "--input-json", "{}", "--json", state_root=state_root)
        assert "stage3-live-gen2" in json.dumps(probe_res)
        GEN_CS.write_text(orig_gen_cs, encoding="utf-8")
        assert_reload_clean("g2->g3", pe_revit("session", "hr", "--launch", r26_id, "--project", str(PE_GEN_CSPROJ), "--configuration", "Debug.R26", "--json", state_root=state_root, timeout=240)[0])

        # 4. Live STA NUnit Pe.Revit.Tests
        for pattern in ("*BridgeDocumentWireTests*", "*OpenDocumentIdentityTests*", "*ReviewedStepChainProofTests*"):
            tres, _ = pe_revit("test", "--attach", "--no-hr", "--no-build", "--launch", r26_id, "--project", str(PE_TESTS_CSPROJ),
                               "--configuration", "Debug.R26", "--match", pattern, "--json", state_root=state_root, timeout=240)
            tr = tres.get("testResult") or tres
            assert tr.get("failed", 1) == 0 and tr.get("passed", 0) > 0, f"Test {pattern} failed: {tres}"
            print(f"[proof 4] PASS {pattern} passed={tr.get('passed')} durationMs={tr.get('durationMs')}", flush=True)

        stop26, _ = pe_revit("session", "stop", "--launch", r26_id, "--unsaved", "discard", "--json", state_root=state_root)
        started_launches.remove(r26_id)
        assert (stop26.get("processStop") or {}).get("confirmedDead") is True and not pid_alive(r26_pid)

        # 3B. Post-Revit-exit durable claim recovery (claims inspect + claims reconcile + ops get)
        for cmd in (("claims", "inspect"), ("claims", "reconcile"), ("ops", "get")):
            rec, _ = pe_revit(*cmd, "--product-id", "Pe.Tools", "--request-id", durable_req_id, "--json", state_root=state_root)
            assert str((rec.get("terminal") or rec).get("verdict") or "").lower() == "committed", (cmd, rec)
        print(f"[proof 3B] PASS post-exit claim recovery req={durable_req_id}", flush=True)

        # 5. Installed auto-activation + user-owned custody refusal
        install_root = tmp_root / "installed-pe-tools"
        install_addin_dir = install_root / "addins/PeTools/2026"
        shutil.copytree(r26_out, install_addin_dir)
        pe_revit("dev-sign", "--create-cert", "--ensure-trust", "--path", str(install_addin_dir), "--json")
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
            listed, _ = pe_revit("session", "list", "--json")
            rows = listed if isinstance(listed, list) else listed.get("sessions", [])
            user_session = next((s for s in rows if (s.get("process") or {}).get("pid") == user_proc.pid), None)
            if user_session is None:
                time.sleep(2)
        assert user_session is not None and user_session.get("custody") == "user-owned", user_session
        assert_no_nonce(user_session, "user-owned session")
        user_lid = user_session["launchId"]
        refused, rproc = pe_revit("session", "stop", "--launch", user_lid, "--json", check=False)
        assert rproc.returncode != 0 and "USER_OWNED_SESSION" in (json.dumps(refused) + rproc.stderr) and pid_alive(user_proc.pid)
        user_proc.kill(); user_proc.wait(timeout=30); manual_procs.remove(user_proc)
        for p in (default_sdk_root / "sessions" / f"{user_lid}.json", default_sdk_root / "sessions/user-receipts" / f"{user_lid}.PeTools.ready.json"):
            p.unlink(missing_ok=True)
        print(f"[proof 5] PASS user-owned refusal launch={user_lid} exit={rproc.returncode}", flush=True)

        # 6. Dev-signed R2024 net48 + restart-only HR refusal
        r24_id = f"s3-r24-{int(time.time())}"
        pe_revit("session", "start", "--project", str(PE_APP_CSPROJ), "--year", "2024", "--configuration", "Debug.R24",
                 "--launch-id", r24_id, "--timeout-sec", "90", "--background", "--json", state_root=state_root, timeout=240)
        started_launches.append(r24_id)
        assert_no_nonce(pe_revit("session", "status", "--launch", r24_id, "--json", state_root=state_root)[0], "r24 status")
        r24_hr, _ = pe_revit("session", "hr", "--launch", r24_id, "--project", str(PE_GEN_CSPROJ), "--configuration", "Debug.R24",
                             "--json", state_root=state_root, check=False)
        assert r24_hr.get("restartRequired") is True, r24_hr
        pe_revit("session", "stop", "--launch", r24_id, "--unsaved", "discard", "--json", state_root=state_root)
        started_launches.remove(r24_id)
        print(f"[proof 6] PASS r24 net48 restartRequired={r24_hr.get('restartRequired')}", flush=True)
    finally:
        if GEN_CS.read_text(encoding="utf-8") != orig_gen_cs:
            GEN_CS.write_text(orig_gen_cs, encoding="utf-8")
        for lid in list(started_launches):
            try: pe_revit("session", "stop", "--launch", lid, "--unsaved", "discard", "--force", "--json", state_root=state_root, check=False)
            except Exception: pass
        for proc in list(manual_procs):
            proc.kill()
        time.sleep(2)
        stray_badges = sorted(active_badge_pids([state_root, default_sdk_root]))
        shutil.rmtree(tmp_root, ignore_errors=True)

    # 7. Clean teardown verification
    stray_revits = sorted(list_revit_pids() - revits_before)
    addins_after = snapshot_dir_sha256(appdata_addins)
    summary = {"STRAY_REVITS": len(stray_revits), "STRAY_BADGES": len(stray_badges),
               "APPDATA_ADDINS_COUNT": len(addins_after), "APPDATA_ADDINS_IDENTICAL": addins_before == addins_after}
    print(f"[proof 7] teardown={json.dumps(summary)}", flush=True)
    assert summary["STRAY_REVITS"] == 0 and summary["STRAY_BADGES"] == 0 and summary["APPDATA_ADDINS_IDENTICAL"], (stray_revits, stray_badges)
    print("STAGE3_LIVE_REVIT_PROOF_PASS " + json.dumps(summary), flush=True)
    return 0


if __name__ == "__main__":
    sys.exit(main())
