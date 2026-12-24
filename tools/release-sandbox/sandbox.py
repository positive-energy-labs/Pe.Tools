"""Unified, focus-safe Windows Sandbox host runner for Pe.Tools.

Installs the pinned VC++ runtime before interactive logon unless --skip-vc-redist
is given, drives guest scripts over wsb exec, enforces a 90s login heartbeat and
checks for remaining Sandbox sessions on teardown. No guest script installs VC++.

Smart App Control adds about 120 s to every MSI operation in the guest (2026-12-23:
start 260 s against 20 s, install 135 s against 12 s). It is turned off inside the
disposable guest, never on the host, unless --smart-app-control is given. A release
needs one `run --smart-app-control` pass. Sandbox ships it in evaluation mode, so that
pass shows its delay and never shows whether it would block an unsigned MSI.

Usage:
    python tools/release-sandbox/sandbox.py status
    python tools/release-sandbox/sandbox.py start --run-dir <dir> [--map HOST=GUEST[:ro|:rw]]... [--smart-app-control] [--skip-vc-redist]
    python tools/release-sandbox/sandbox.py exec --id <id> [--system] (--cmd CMD | --ps FILE_OR_CODE)
    python tools/release-sandbox/sandbox.py run --candidate <dir> --releases <dir> --run-dir <dir> [--smart-app-control] [--skip-vc-redist]
    python tools/release-sandbox/sandbox.py stop [--id <id> | --all]
"""

from __future__ import annotations

import argparse
import base64
import ctypes
import json
import os
import re
import shutil
import subprocess
import sys
import time
import xml.sax.saxutils as xml_escape
from pathlib import Path

QUIET = getattr(subprocess, "CREATE_NO_WINDOW", 0)
SCRIPT_DIR = Path(__file__).resolve().parent
REPO_ROOT = SCRIPT_DIR.parents[1]
DEFAULT_VCREDIST = Path.home() / "WindowsSandbox" / "InstallerTests" / "Input" / "VcRuntime" / "vc_redist.x64.exe"
PINNED_VCREDIST_SHA256 = "843068991DAAA1F73AD9F6239BCE4D0F6A07A51F18C37EA2A867E9BECA71295C"


def run_quiet(
    argv: list[str],
    *,
    timeout: int = 300,
    cwd: Path | None = None,
) -> subprocess.CompletedProcess[str]:
    # Windows PowerShell must build its own module path even when launched from pwsh.
    env = None
    if argv[0].lower() == "powershell.exe":
        env = {key: value for key, value in os.environ.items() if key.lower() != "psmodulepath"}
    return subprocess.run(
        argv,
        env=env,
        cwd=cwd,
        capture_output=True,
        text=True,
        encoding="utf-8",
        errors="replace",
        timeout=timeout,
        creationflags=QUIET,
    )


def list_sandboxes() -> list[str]:
    res = run_quiet(["wsb", "list", "--raw"], timeout=30)
    if res.returncode != 0:
        raise RuntimeError(f"wsb list failed ({res.returncode}): {res.stderr.strip() or res.stdout.strip()}")
    data = json.loads(res.stdout or "{}")
    ids: list[str] = []
    for entry in data.get("WindowsSandboxEnvironments", []):
        if isinstance(entry, str):
            ids.append(entry)
        elif isinstance(entry, dict) and entry.get("Id"):
            ids.append(str(entry["Id"]))
    return ids


def remote_session_pids() -> list[int]:
    if os.name != "nt":
        return []
    res = run_quiet(
        ["tasklist", "/FI", "IMAGENAME eq WindowsSandboxRemoteSession.exe", "/FO", "CSV", "/NH"],
        timeout=15,
    )
    pids: list[int] = []
    for line in res.stdout.splitlines():
        parts = [p.strip().strip('"') for p in line.split(",")]
        if len(parts) >= 2 and parts[0].lower() == "windowssandboxremotesession.exe" and parts[1].isdigit():
            pids.append(int(parts[1]))
    return pids


def _minimize_pid_windows(target_pids: set[int]) -> int:
    if os.name != "nt" or not target_pids:
        return 0
    user32 = ctypes.windll.user32
    sw_showminnoactive = 7
    minimized = 0
    enum_proc = ctypes.WINFUNCTYPE(ctypes.c_bool, ctypes.c_void_p, ctypes.c_void_p)

    def cb(hwnd, _lparam):
        nonlocal minimized
        if not user32.IsWindowVisible(hwnd):
            return True
        pid = ctypes.c_ulong()
        user32.GetWindowThreadProcessId(hwnd, ctypes.byref(pid))
        if pid.value in target_pids:
            user32.ShowWindowAsync(hwnd, sw_showminnoactive)
            minimized += 1
        return True

    user32.EnumWindows(enum_proc(cb), 0)
    return minimized


def _foreground_hwnd() -> int:
    if os.name != "nt":
        return 0
    return int(ctypes.windll.user32.GetForegroundWindow())


def build_wsb_config(
    mappings: list[tuple[Path, str, bool]],
    *,
    networking: bool = True,
    memory_mb: int = 6144,
) -> str:
    folders = []
    for host_path, guest_path, read_only in mappings:
        h = xml_escape.escape(str(host_path.resolve()))
        g = xml_escape.escape(guest_path)
        ro = "true" if read_only else "false"
        folders.append(
            f"<MappedFolder><HostFolder>{h}</HostFolder>"
            f"<SandboxFolder>{g}</SandboxFolder><ReadOnly>{ro}</ReadOnly></MappedFolder>"
        )
    return (
        "<Configuration>"
        f"<MemoryInMB>{int(memory_mb)}</MemoryInMB>"
        f"<Networking>{'Enable' if networking else 'Disable'}</Networking>"
        "<AudioInput>Disable</AudioInput>"
        "<VideoInput>Disable</VideoInput>"
        "<PrinterRedirection>Disable</PrinterRedirection>"
        "<ClipboardRedirection>Disable</ClipboardRedirection>"
        f"<MappedFolders>{''.join(folders)}</MappedFolders>"
        "</Configuration>"
    )


def encode_ps(script: str) -> str:
    return base64.b64encode(script.encode("utf-16-le")).decode("ascii")


_WSB_EXIT_RE = re.compile(r"Process exited with code:\s*(-?\d+)")


def wsb_exec(
    sandbox_id: str,
    command: str,
    *,
    run_as: str = "ExistingLogin",
    timeout: int = 300,
) -> dict:
    t0 = time.monotonic()
    res = run_quiet(
        ["wsb", "exec", "--id", sandbox_id, "-r", run_as, "-c", command],
        timeout=timeout,
    )
    stdout = res.stdout.strip()
    stderr = res.stderr.strip()
    # wsb.exe itself often returns 0 even when the guest process failed, printing
    # "Process exited with code: <N>" on stdout. Surface the real guest exit code.
    guest_exit = res.returncode
    if res.returncode == 0:
        m = _WSB_EXIT_RE.search(stdout)
        if m:
            guest_exit = int(m.group(1))
    return {
        "exitCode": guest_exit,
        "wsbExitCode": res.returncode,
        "elapsedMs": int((time.monotonic() - t0) * 1000),
        "stdout": stdout,
        "stderr": stderr,
    }


def wsb_exec_ps(
    sandbox_id: str,
    script: str,
    *,
    run_as: str = "ExistingLogin",
    timeout: int = 300,
    guest_log: str | None = None,
) -> dict:
    if guest_log:
        wrapped = (
            f"$ErrorActionPreference = 'Stop'\n"
            f"$__log = '{guest_log}'\n"
            f"try {{\n{script}\n}} catch {{\n"
            f"  [IO.File]::WriteAllText($__log, $_.Exception.ToString() + \"`n\" + $_.ScriptStackTrace)\n"
            f"  exit 1\n"
            f"}}\n"
        )
    else:
        wrapped = script
    encoded = encode_ps(wrapped)
    cmd = f"powershell.exe -NoProfile -NonInteractive -ExecutionPolicy Bypass -WindowStyle Hidden -EncodedCommand {encoded}"
    return wsb_exec(sandbox_id, cmd, run_as=run_as, timeout=timeout)


def stop_sandbox(sandbox_id: str) -> dict:
    t0 = time.monotonic()
    # Best-effort graceful guest shutdown first to avoid wcifs.sys / handle buildup.
    try:
        wsb_exec(sandbox_id, "shutdown.exe /s /t 2 /f", run_as="System", timeout=15)
    except Exception:
        pass
    stop_res = run_quiet(["wsb", "stop", "--id", sandbox_id], timeout=60)
    deadline = time.monotonic() + 30
    while time.monotonic() < deadline:
        if sandbox_id not in list_sandboxes():
            break
        time.sleep(0.5)
    remaining_ids = list_sandboxes()
    # Reap any orphaned WindowsSandboxRemoteSession viewers if no sandboxes remain.
    killed_viewers: list[int] = []
    if not remaining_ids:
        for pid in remote_session_pids():
            kill = run_quiet(["taskkill", "/PID", str(pid), "/F"], timeout=15)
            if kill.returncode == 0:
                killed_viewers.append(pid)
    return {
        "id": sandbox_id,
        "stopExitCode": stop_res.returncode,
        "elapsedMs": int((time.monotonic() - t0) * 1000),
        "remainingSandboxes": remaining_ids,
        "remainingRemoteSessions": remote_session_pids(),
        "killedOrphanViewers": killed_viewers,
    }


def start_sandbox(
    run_dir: Path,
    *,
    extra_mappings: list[tuple[Path, str, bool]] | None = None,
    input_dir: Path | None = None,
    evidence_dir: Path | None = None,
    networking: bool = True,
    memory_mb: int = 6144,
    vc_redist: Path | None = DEFAULT_VCREDIST,
    skip_vc_redist: bool = False,
    repair_webview2: bool = False,
    visible: bool = False,
    replace: bool = False,
    login_timeout: int = 90,
    smart_app_control: bool = False,
) -> dict:
    run_dir = run_dir.resolve()
    run_dir.mkdir(parents=True, exist_ok=True)
    ev_dir = (evidence_dir or (run_dir / "evidence")).resolve()
    ev_dir.mkdir(parents=True, exist_ok=True)

    existing = list_sandboxes()
    if existing:
        if not replace:
            raise RuntimeError(f"Sandbox already running: {existing}. Pass --replace or stop it first.")
        for sid in existing:
            stop_sandbox(sid)

    mappings: list[tuple[Path, str, bool]] = []
    if input_dir is not None:
        mappings.append((input_dir.resolve(), r"C:\GateInput", True))
    mappings.append((ev_dir, r"C:\GateEvidence", False))

    vc_guest_path = ""
    if not skip_vc_redist:
        if vc_redist is None or not vc_redist.is_file():
            raise RuntimeError(f"No VC++ runtime installer at {vc_redist}. Stage it or pass --skip-vc-redist.")
        # If vc_redist is already inside input_dir, reuse C:\GateInput\vc_redist.x64.exe.
        if input_dir is not None and (input_dir / "vc_redist.x64.exe").is_file():
            vc_guest_path = r"C:\GateInput\vc_redist.x64.exe"
        else:
            mappings.append((vc_redist.parent.resolve(), r"C:\GateVcSrc", True))
            vc_guest_path = rf"C:\GateVcSrc\{vc_redist.name}"

    if extra_mappings:
        mappings.extend(extra_mappings)

    cfg = build_wsb_config(mappings, networking=networking, memory_mb=memory_mb)

    t0 = time.monotonic()
    res = run_quiet(["wsb", "start", "--config", cfg, "--raw"], timeout=120)
    if res.returncode != 0:
        raise RuntimeError(f"wsb start failed ({res.returncode}): {res.stderr.strip() or res.stdout.strip()}")
    boot_ms = int((time.monotonic() - t0) * 1000)

    sandbox_id = ""
    try:
        sandbox_id = str(json.loads(res.stdout).get("Id") or "")
    except Exception:
        pass
    if not sandbox_id:
        active = list_sandboxes()
        if not active:
            raise RuntimeError("wsb start returned success but wsb list is empty")
        sandbox_id = active[-1]

    try:
        # 1. Prepare the guest before interactive logon.
        t_pre = time.monotonic()
        repair_flag = "$true" if repair_webview2 else "$false"
        keep_trust_check = "$true" if smart_app_control else "$false"
        preamble_ps = f"""
$ErrorActionPreference = 'Stop'
$sw = [Diagnostics.Stopwatch]::StartNew()
$ci = 'HKLM:\\SYSTEM\\CurrentControlSet\\Control\\CI\\Policy'
$sacBefore = (Get-ItemProperty $ci -ErrorAction SilentlyContinue).VerifiedAndReputablePolicyState
if (-not {keep_trust_check}) {{
    Set-ItemProperty -Path $ci -Name 'VerifiedAndReputablePolicyState' -Value 0 -Type DWord
    $ciOut = (' ' | C:\\Windows\\System32\\CiTool.exe -r 2>&1) -join "`n"
    if ($LASTEXITCODE -ne 0) {{ throw "CiTool refresh failed with exit ${{LASTEXITCODE}}: $ciOut" }}
}}
$sacAfter = (Get-ItemProperty $ci -ErrorAction SilentlyContinue).VerifiedAndReputablePolicyState
$wvRepaired = $false
$wvBefore = $null
$wvAfter = $null
$wvReg = 'HKLM:\\SOFTWARE\\WOW6432Node\\Microsoft\\EdgeUpdate\\Clients\\{{F3017226-FE2A-4295-8BDF-00C3A9A7E4C5}}'
$wvBefore = (Get-ItemProperty $wvReg -ErrorAction SilentlyContinue).pv
if ({repair_flag}) {{
    $wvRoot = 'C:\\Program Files (x86)\\Microsoft\\EdgeWebView\\Application'
    $disk = Get-ChildItem $wvRoot -Directory -ErrorAction SilentlyContinue | Where-Object {{ Test-Path (Join-Path $_.FullName 'msedgewebview2.exe') }} | Sort-Object Name -Descending | Select-Object -First 1
    if ($disk -and $wvBefore -ne $disk.Name) {{
        Set-ItemProperty -Path $wvReg -Name 'pv' -Value $disk.Name -ErrorAction Stop
        $wvRepaired = $true
        $wvAfter = $disk.Name
    }}
}}

$vcPath = '{vc_guest_path}'
$vcExit = $null
$vcMs = $null
$vcSha = $null
if ($vcPath -and (Test-Path -LiteralPath $vcPath)) {{
    $vcSha = (Get-FileHash -LiteralPath $vcPath -Algorithm SHA256).Hash
    if ($vcSha -ne '{PINNED_VCREDIST_SHA256}') {{ throw "Pinned VC++ SHA-256 mismatch: $vcSha" }}
    $vcLocal = Join-Path $env:TEMP 'vc_redist.x64.exe'
    $vcLog = Join-Path $env:TEMP 'vcRuntime.log'
    Copy-Item -LiteralPath $vcPath -Destination $vcLocal -Force
    $swVc = [Diagnostics.Stopwatch]::StartNew()
    $proc = Start-Process $vcLocal -ArgumentList @('/install', '/quiet', '/norestart', '/log', $vcLog) -PassThru -Wait -WindowStyle Hidden
    $swVc.Stop()
    $vcExit = $proc.ExitCode
    $vcMs = [int]$swVc.ElapsedMilliseconds
    if (Test-Path $vcLog) {{ Copy-Item $vcLog 'C:\\GateEvidence\\vcRuntime.log' -Force }}
    if ($vcExit -notin 0, 3010) {{ throw "vc_redist.x64.exe failed with exit $vcExit" }}
}}
$sw.Stop()
[ordered]@{{
    smartAppControlBefore = $sacBefore
    smartAppControlAfter = $sacAfter
    vcRuntimeSha256 = $vcSha
    vcExit = $vcExit
    vcMs = $vcMs
    webviewRegBefore = $wvBefore
    webviewRepaired = $wvRepaired
    webviewRegAfter = $wvAfter
    totalMs = [int]$sw.ElapsedMilliseconds
}} | ConvertTo-Json -Depth 5 | Set-Content -LiteralPath 'C:\\GateEvidence\\preamble.json' -Encoding UTF8
"""
        pre_res = wsb_exec_ps(sandbox_id, preamble_ps, run_as="System", timeout=600)
        if pre_res["exitCode"] != 0:
            raise RuntimeError(f"Guest preamble failed: {pre_res}")
        preamble_ms = int((time.monotonic() - t_pre) * 1000)
        preamble_data = json.loads((ev_dir / "preamble.json").read_text(encoding="utf-8-sig"))

        # 2. Connect interactive WDAGUtilityAccount logon session without hanging on pipes.
        t_login = time.monotonic()
        viewers_before = set(remote_session_pids())
        fg_before = _foreground_hwnd()
        subprocess.Popen(
            ["wsb", "connect", "--id", sandbox_id],
            stdin=subprocess.DEVNULL,
            stdout=subprocess.DEVNULL,
            stderr=subprocess.DEVNULL,
            close_fds=True,
            creationflags=QUIET,
        )

        # Poll for ExistingLogin readiness (90s boot-heartbeat fail-fast) and minimize viewer if not --visible.
        login_ready = False
        minimized = False
        deadline = time.monotonic() + login_timeout
        while time.monotonic() < deadline:
            if not visible and not minimized:
                new_viewers = set(remote_session_pids()) - viewers_before
                if new_viewers and _minimize_pid_windows(new_viewers) > 0:
                    minimized = True
                    if fg_before and os.name == "nt":
                        ctypes.windll.user32.SetForegroundWindow(fg_before)
            probe = wsb_exec(sandbox_id, "cmd.exe /c echo READY", run_as="ExistingLogin", timeout=15)
            if probe["exitCode"] == 0:
                login_ready = True
                break
            time.sleep(0.75)

        if not login_ready:
            raise TimeoutError(
                f"Sandbox {sandbox_id} did not reach interactive ExistingLogin within {login_timeout}s"
            )
        # One final minimize pass in case the RDP window appeared just as login completed.
        if not visible:
            new_viewers = set(remote_session_pids()) - viewers_before
            if new_viewers:
                _minimize_pid_windows(new_viewers)
                if fg_before and os.name == "nt":
                    ctypes.windll.user32.SetForegroundWindow(fg_before)

        login_ms = int((time.monotonic() - t_login) * 1000)
        session = {
            "id": sandbox_id,
            "runDir": str(run_dir),
            "evidenceDir": str(ev_dir),
            "timings": {
                "bootMs": boot_ms,
                "preambleMs": preamble_ms,
                "loginReadyMs": login_ms,
                "totalReadyMs": int((time.monotonic() - t0) * 1000),
            },
            "preamble": preamble_data,
        }
        (run_dir / "sandbox-session.json").write_text(json.dumps(session, indent=2), encoding="utf-8")
        return session
    except Exception:
        stop_sandbox(sandbox_id)
        raise


def run_lifecycle(
    candidate: Path,
    releases: Path,
    run_dir: Path,
    *,
    keep_open: bool = False,
    timeout: int = 3600,
    **session_options,
) -> dict:
    """Run Lifecycle.ps1, the same script the cloud job runs, on a clean client Windows."""
    run_dir = run_dir.resolve()
    input_dir = run_dir / "input"
    evidence_dir = run_dir / "evidence"
    if evidence_dir.exists() or input_dir.exists():
        raise RuntimeError(f"{run_dir} already holds a run. Name a new --run-dir.")
    for folder in ("release-sandbox", "diagnostics"):
        shutil.copytree(REPO_ROOT / "tools" / folder, input_dir / "tools" / folder)
    shutil.copy2(REPO_ROOT / "product.payloads.json", input_dir)

    session = start_sandbox(
        run_dir,
        input_dir=input_dir,
        evidence_dir=evidence_dir,
        extra_mappings=[(candidate, r"C:\GateCandidate", True), (releases, r"C:\GateReleases", True)],
        **session_options,
    )
    try:
        guest = wsb_exec(
            session["id"],
            r"powershell.exe -NoProfile -NonInteractive -ExecutionPolicy Bypass -WindowStyle Hidden"
            r" -File C:\GateInput\tools\release-sandbox\Lifecycle.ps1 -CandidateDirectory C:\GateCandidate"
            r" -ReleaseDirectory C:\GateReleases -Output C:\GateEvidence",
            timeout=timeout,
        )
        phases_file = evidence_dir / "phases.json"
        phases = json.loads(phases_file.read_text(encoding="utf-8-sig")) if phases_file.is_file() else []
        proven = guest["exitCode"] == 0 and bool(phases) and all(phase["status"] == "passed" for phase in phases)
        return {"proven": proven, "session": session, "guestExec": guest, "phases": phases, "keptOpen": keep_open}
    finally:
        if not keep_open:
            stop_sandbox(session["id"])


def parse_mapping(raw: str) -> tuple[Path, str, bool]:
    parts = raw.split("=")
    if len(parts) != 2:
        raise argparse.ArgumentTypeError(f"Expected HOST=GUEST[:ro|:rw], got {raw}")
    host_str, guest_spec = parts
    read_only = True
    if guest_spec.endswith(":rw"):
        guest_path, read_only = guest_spec[:-3], False
    elif guest_spec.endswith(":ro"):
        guest_path, read_only = guest_spec[:-3], True
    else:
        guest_path = guest_spec
    return (Path(host_str), guest_path, read_only)


def main(argv: list[str]) -> int:
    parser = argparse.ArgumentParser(description="Unified focus-safe Windows Sandbox runner for Pe.Tools")
    sub = parser.add_subparsers(dest="verb", required=True)

    sub.add_parser("status", help="List running Sandboxes and remote session viewers")

    p_start = sub.add_parser("start", help="Boot Sandbox with pinned VC++ setup and interactive logon")
    p_start.add_argument("--run-dir", required=True, type=Path)
    p_start.add_argument("--input-dir", type=Path)
    p_start.add_argument("--evidence-dir", type=Path)
    p_start.add_argument("--map", action="append", type=parse_mapping, default=[])
    p_start.add_argument("--no-network", action="store_true")
    p_start.add_argument("--memory-mb", type=int, default=6144)
    p_start.add_argument("--vc-redist", type=Path, default=DEFAULT_VCREDIST)
    p_start.add_argument("--skip-vc-redist", action="store_true")
    p_start.add_argument("--repair-webview2", action="store_true")
    p_start.add_argument("--visible", action="store_true")
    p_start.add_argument("--replace", action="store_true")
    p_start.add_argument("--login-timeout", type=int, default=90)
    p_start.add_argument("--smart-app-control", action="store_true", help="Leave the guest's Smart App Control on")

    p_exec = sub.add_parser("exec", help="Execute a command or PowerShell script inside a running Sandbox")
    p_exec.add_argument("--id", required=True)
    p_exec.add_argument("--system", action="store_true")
    p_exec.add_argument("--cmd")
    p_exec.add_argument("--ps")
    p_exec.add_argument("--guest-log", help="Guest path to capture unhandled PowerShell exception details")
    p_exec.add_argument("--timeout", type=int, default=300)

    p_run = sub.add_parser("run", help="Run the whole installer lifecycle on a clean client Windows")
    p_run.add_argument("--candidate", required=True, type=Path, help="Folder with the MSI, its receipt and SHA256SUMS")
    p_run.add_argument("--releases", required=True, type=Path, help="Folder with v0.7.42 and v0.7.47, each holding its MSI")
    p_run.add_argument("--run-dir", required=True, type=Path)
    p_run.add_argument("--smart-app-control", action="store_true", help="Leave the guest's Smart App Control on")
    p_run.add_argument("--skip-vc-redist", action="store_true", help="Do not preinstall the VC++ runtime")
    p_run.add_argument("--timeout", type=int, default=3600)
    p_run.add_argument("--keep-open", action="store_true")
    p_run.add_argument("--repair-webview2", action="store_true")
    p_run.add_argument("--visible", action="store_true")
    p_run.add_argument("--replace", action="store_true")

    p_stop = sub.add_parser("stop", help="Gracefully shut down and stop Sandbox(es) with zero stragglers")
    p_stop.add_argument("--id")
    p_stop.add_argument("--all", action="store_true")

    args = parser.parse_args(argv)
    if args.verb == "status":
        print(json.dumps({"running": list_sandboxes(), "remoteSessions": remote_session_pids()}, indent=2))
        return 0
    if args.verb == "start":
        out = start_sandbox(
            args.run_dir,
            extra_mappings=args.map,
            input_dir=args.input_dir,
            evidence_dir=args.evidence_dir,
            networking=not args.no_network,
            memory_mb=args.memory_mb,
            vc_redist=args.vc_redist,
            skip_vc_redist=args.skip_vc_redist,
            repair_webview2=args.repair_webview2,
            visible=args.visible,
            replace=args.replace,
            login_timeout=args.login_timeout,
            smart_app_control=args.smart_app_control,
        )
        print(json.dumps(out, indent=2))
        return 0
    if args.verb == "exec":
        run_as = "System" if args.system else "ExistingLogin"
        if args.cmd:
            out = wsb_exec(args.id, args.cmd, run_as=run_as, timeout=args.timeout)
        elif args.ps:
            ps_path = Path(args.ps)
            script = ps_path.read_text(encoding="utf-8-sig") if ps_path.is_file() else args.ps
            out = wsb_exec_ps(args.id, script, run_as=run_as, timeout=args.timeout, guest_log=args.guest_log)
        else:
            parser.error("exec requires --cmd or --ps")
        print(json.dumps(out, indent=2))
        return int(out["exitCode"])
    if args.verb == "run":
        out = run_lifecycle(
            args.candidate,
            args.releases,
            args.run_dir,
            keep_open=args.keep_open,
            timeout=args.timeout,
            smart_app_control=args.smart_app_control,
            skip_vc_redist=args.skip_vc_redist,
            repair_webview2=args.repair_webview2,
            visible=args.visible,
            replace=args.replace,
        )
        print(json.dumps(out, indent=2))
        return 0 if out["proven"] else 1
    if args.verb == "stop":
        ids = list_sandboxes() if args.all else ([args.id] if args.id else list_sandboxes())
        results = [stop_sandbox(sid) for sid in ids]
        print(json.dumps({"stopped": results}, indent=2))
        return 0
    return 1


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
