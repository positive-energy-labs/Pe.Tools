"""The machine: what holds it, whether a heavy step may start, and a receipted stop.

usage: python machine.py admit <kind> [--need <capability>] [--json]   ADMIT, HOLD, REFUSE or NEEDS; exit 0, 3, 4 or 5
       python machine.py run <kind> [--wait <seconds>] [--owns-suite] [--here] [--need <capability>] -- <command> [args...]
           waits for the kind's lane and memory; a build then runs on a quarter of the cores; --wait gives up, the default does not
           stop a job with SIGTERM to this coordinator, which stops its command; SIGKILL frees the lane but leaves
           the command running. Windows stops leftover job members either way
       python machine.py admit suite --owns-suite   a delegated child whose brief names it the owner of a suite says so
       python machine.py who [--all] [--json]     every process this repo's work can attribute, biggest first
       python machine.py stop <pid> [<pid>...]    stop processes `who` marks stoppable; refuses the rest; writes a receipt
       python machine.py prune [--dry]            explicitly stop every editor and bystander app

Two lanes, one command each across all checkouts: suite (kinds suite, browser) and build (kinds build, codegen).
       The repo's heavy commands take their lane themselves and say who holds it while they wait: verify, gate, tla,
       a test run of more than four files, browser journeys, the web build, a C# export, `dotnet` through workstation.py with-sdk-source.
       Wrap only what is not one of those. A command started inside a lane reuses it.

kinds: light (one package tsc, touched tests, one guard); takes no lane
       build (a C# build or portable C# test project, a web bundle, all guards)
       codegen (a multi-package tsc; children may run it)
       suite (full vitest, a workspace-wide check)
       revit-test (pe-revit test, one Revit, no host)                     needs windows-desk
       browser (dev host + web + one Chrome, no Revit)
       revit-drive (one Revit + host + web + Chrome, all cold; a driver whose Revit is already up asks for browser)  needs windows-desk

capabilities: windows-desk, windows, linux. `windows` is the PC with private files, older Revit years and cloud models; `windows-desk` is any
       Windows machine with Revit. Either needs an interactive session, and this program cannot tell the two machines apart.
       A host that lacks the capability prints one stdout line and exits 5:
       NEEDS {"capability": "...", "ref": "<HEAD sha>", "argv": [...]}
       That line is the complete cross-host request: replay argv at ref on a host that has the capability.
       PE_HOST_ROLE=appliance sends suite and codegen out as NEEDS linux unless --here is passed.

Floors come from the 2026-11-03 machine budget: measured footprint plus about 2 GiB headroom.
       revit-test 6 and revit-drive 8 are the owner ruling of 2026-11-23 ("10 GiB is enough"), down from 8 and 14.
`stop` never touches Revit (pe-revit session owns it), the installed product host, agent hosts,
       or any process named in PE_PROTECTED_PROCS (comma-separated process names or command-line fragments).
`admit` is diagnostic only: a snapshot cannot reserve capacity. Use `run` for a bounded command.
admit-only: revit-test, revit-drive; pe-revit session owns SDK lifetimes, outside run's kill-on-close job.
Pruning editors and bystander apps is explicit; admission never stops someone else's work.
Receipts: .artifacts/machine/stops.jsonl in the root checkout, one line per stop, with the caller's T3 thread.
"""
import ctypes
import datetime as dt
import json
import os
from pathlib import Path
import re
import signal
import subprocess
import sys
import time

FLOORS_GIB = {"light": 6, "codegen": 8, "build": 8, "suite": 8, "revit-test": 6, "browser": 8, "revit-drive": 8}
STOP_GIB = 4  # below this, finish the in-flight step and start nothing
DESK_ROOT = os.path.dirname(os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__)))))
RECEIPTS = os.path.join(DESK_ROOT, ".artifacts", "machine", "stops.jsonl")
NEEDS_EXIT = 5
KIND_NEEDS = {"revit-test": "windows-desk", "revit-drive": "windows-desk"}
CAPABILITIES = ("windows-desk", "windows", "linux")
APPLIANCE_KINDS = ("suite", "codegen")  # an appliance host keeps its CPU for interactive work

# kind, stoppable, and the test on (name, command line). First match wins.
KINDS = [
    ("revit", False, lambda n, c: n in ("revit", "revitworker", "revitbrowsersubprocess")),
    ("agent-host", False, lambda n, c: n in ("claude", "codex", "t3 code (nightly)", "t3 code", "muse", "t3") or "\\.codex\\" in c or "/.codex/" in c),
    ("editor", True, lambda n, c: n in ("zed", "code") or "tsserver" in c or "vtsls" in c or "\\zed\\" in c or "/zed/" in c or "language-service" in c),
    ("installed-host", False, lambda n, c: n == "pe.host" and "positive energy" in c and "pe.tools" in c and "bin" in c),
    ("test-worker", True, lambda n, c: n == "node" and "vitest" in c),
    ("codegen", True, lambda n, c: n == "node" and ("route-graphs" in c or "codegen" in c)),
    ("dev-server", True, lambda n, c: n in ("pe.host",) or (n == "node" and ("dev-web.ts" in c or "src/dev.ts" in c or "jiti src/index.ts" in c or "jiti-cli.mjs\" src/index.ts" in c or ("vite-plus\\bin\\vp" in c or "vite-plus/bin/vp" in c) and " dev" in c or "/vp exec jiti" in c))),
    ("build-server", True, lambda n, c: n in ("vbcscompiler", "msbuild") or (n == "dotnet" and ("build-server" in c or "msbuild" in c or "vbcscompiler" in c))),
    ("agent-browser", True, lambda n, c: n in ("chrome", "chromium", "chrome-headless-shell") and ("--remote-debugging-port" in c or "\\.artifacts\\" in c or "/.artifacts/" in c or "pea-browser" in c or "ms-playwright" in c)),
    ("bystander", True, lambda n, c: n in ("chrome", "msedge", "chatgpt")),
    ("webview", False, lambda n, c: n == "msedgewebview2"),  # hosts other apps' windows, so its owner is unknown
    ("node-other", True, lambda n, c: n == "node"),
    ("dotnet-other", False, lambda n, c: n == "dotnet"),
]
WORKTREE = re.compile(r"(?:\\|/)(?:\.t3(?:\\|/)worktrees(?:\\|/)Pe\.Tools(?:\\|/)([^\\/\" ]+)|(?:source(?:\\|/)repos|src)(?:\\|/)(Pe\.Tools[^\\/\" ]*))", re.I)


def free_gib():
    if os.name != "nt":
        meminfo = Path("/proc/meminfo")
        if meminfo.is_file():
            values = {}
            for line in meminfo.read_text(encoding="utf-8", errors="replace").splitlines():
                parts = line.split()
                if len(parts) >= 2 and parts[0] in ("MemTotal:", "MemAvailable:"):
                    values[parts[0]] = int(parts[1]) * 1024
            if "MemTotal:" in values and "MemAvailable:" in values:
                return values["MemAvailable:"] / 2**30, values["MemTotal:"] / 2**30
        if hasattr(os, "sysconf"):
            page = os.sysconf("SC_PAGE_SIZE")
            total = os.sysconf("SC_PHYS_PAGES") * page
            avail = os.sysconf("SC_AVPHYS_PAGES") * page if "SC_AVPHYS_PAGES" in os.sysconf_names else total
            return avail / 2**30, total / 2**30
        return 0.0, 0.0

    class Status(ctypes.Structure):
        _fields_ = [
            ("dwLength", ctypes.c_ulong), ("dwMemoryLoad", ctypes.c_ulong),
            ("ullTotalPhys", ctypes.c_ulonglong), ("ullAvailPhys", ctypes.c_ulonglong),
            ("ullTotalPageFile", ctypes.c_ulonglong), ("ullAvailPageFile", ctypes.c_ulonglong),
            ("ullTotalVirtual", ctypes.c_ulonglong), ("ullAvailVirtual", ctypes.c_ulonglong),
            ("ullAvailExtendedVirtual", ctypes.c_ulonglong),
        ]

    status = Status()
    status.dwLength = ctypes.sizeof(Status)
    ctypes.windll.kernel32.GlobalMemoryStatusEx(ctypes.byref(status))
    return status.ullAvailPhys / 2**30, status.ullTotalPhys / 2**30


def _posix_processes():
    fmt = "pid=,ppid=,rss=,etimes=,comm=,args=" if sys.platform.startswith("linux") else "pid=,ppid=,rss=,comm=,args="
    res = subprocess.run(["ps", "-eo", fmt], capture_output=True, encoding="utf-8", errors="replace")
    result = []
    for line in res.stdout.splitlines():
        if sys.platform.startswith("linux"):
            parts = line.strip().split(None, 5)
            if len(parts) < 5:
                continue
            pid_s, ppid_s, rss_s, etimes_s, comm = parts[:5]
            cmd = parts[5] if len(parts) > 5 else comm
            age_min = int(etimes_s) // 60 if etimes_s.isdigit() else None
        else:
            parts = line.strip().split(None, 4)
            if len(parts) < 4:
                continue
            pid_s, ppid_s, rss_s, comm = parts[:4]
            cmd = parts[4] if len(parts) > 4 else comm
            age_min = None
        if not (pid_s.isdigit() and ppid_s.isdigit() and rss_s.isdigit()):
            continue
        name = Path(comm).name.lower()
        kind, stoppable = classify(name, cmd)
        m = WORKTREE.search(cmd)
        checkout = (m.group(1) or m.group(2)) if m else ""
        result.append({
            "pid": int(pid_s), "ppid": int(ppid_s), "name": name, "kind": kind,
            "stoppable": stoppable, "gib": round((int(rss_s) * 1024) / 2**30, 2),
            "age_min": age_min, "checkout": checkout, "cmd": cmd,
        })
    return result


# TODO: Distinguish idle MSBuild/Roslyn servers from active builds before offering cleanup.
# TODO: Measure kernel-pool memory under writer load before attributing growth to uptime.
def processes():
    if os.name != "nt":
        return _posix_processes()
    script = ("[Console]::OutputEncoding = [Text.Encoding]::UTF8; Get-CimInstance Win32_Process | Select-Object ProcessId,ParentProcessId,Name,CommandLine,"
              "WorkingSetSize,@{n='Created';e={$_.CreationDate.ToUniversalTime().ToString('o')}} | ConvertTo-Json -Compress")
    out = subprocess.run(
        ["powershell", "-NoProfile", "-NonInteractive", "-Command", script],
        capture_output=True, encoding="utf-8",
        creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0),
    ).stdout
    rows = json.loads(out or "[]", strict=False)  # PS 5.1 ConvertTo-Json leaves raw newlines from multi-line command lines
    now = dt.datetime.now(dt.timezone.utc)
    result = []
    for r in rows:
        name = (r.get("Name") or "").lower()
        if name.endswith(".exe"):
            name = name[:-4]
        cmd = r.get("CommandLine") or ""
        kind, stoppable = classify(name, cmd)
        m = WORKTREE.search(cmd)
        checkout = (m.group(1) or m.group(2)) if m else ""
        created = r.get("Created")
        age_min = None
        if created:
            try:
                age_min = int((now - dt.datetime.fromisoformat(created.replace("Z", "+00:00"))).total_seconds() // 60)
            except ValueError:
                age_min = None
        result.append({
            "pid": r.get("ProcessId"), "ppid": r.get("ParentProcessId"), "name": name, "kind": kind,
            "stoppable": stoppable, "gib": round((r.get("WorkingSetSize") or 0) / 2**30, 2),
            "age_min": age_min, "checkout": checkout, "cmd": cmd,
        })
    return result


PRUNE_KINDS = ("editor", "bystander")


def protected_procs():
    return [t.strip().lower() for t in os.environ.get("PE_PROTECTED_PROCS", "").split(",") if t.strip()]


def classify(name, cmd):
    cmd = cmd.lower()
    if any(t == name or t in cmd for t in protected_procs()):
        return "protected", False
    for k, s, test in KINDS:
        if test(name, cmd):
            return k, s
    return "other", False


def prune(dry):
    victims = [p for p in processes() if p["kind"] in PRUNE_KINDS]
    gib = sum(p["gib"] for p in victims)
    print(f"prune: {len(victims)} editor and bystander processes, {gib:.1f} GiB resident" + (" (dry run, nothing stopped)" if dry else ""))
    if dry or not victims:
        for p in sorted(victims, key=lambda p: -p["gib"])[:8]:
            print(f"  pid {p['pid']} {p['kind']} {p['name']} {p['gib']} GiB")
        return 0
    # taskkill /T takes each tree by its root, so a child already gone is "not running", not a failure
    return stop([p["pid"] for p in sorted(victims, key=lambda p: -p["gib"])])


def head_ref():
    res = subprocess.run(["git", "rev-parse", "HEAD"], capture_output=True, text=True, cwd=DESK_ROOT)
    dirty = subprocess.run(["git", "status", "--porcelain", "--untracked-files=no"], capture_output=True, text=True, cwd=DESK_ROOT).stdout.strip()
    if dirty:
        print("NEEDS carries HEAD only; uncommitted changes stay on this host", file=sys.stderr)
    return res.stdout.strip() if res.returncode == 0 else ""


def windows_session_zero():
    session = ctypes.c_ulong()
    ok = ctypes.windll.kernel32.ProcessIdToSessionId(os.getpid(), ctypes.byref(session))
    return bool(ok) and session.value == 0


def has_capability(capability):
    if capability in ("windows-desk", "windows"):
        return os.name == "nt" and not windows_session_zero()
    if capability == "linux":
        return sys.platform.startswith("linux")
    raise ValueError(f"unknown capability {capability}; capabilities: {', '.join(CAPABILITIES)}")


def take_need(argv):
    """Remove --need <capability> / --need=<capability> from argv before the command separator."""
    split = argv.index("--") if "--" in argv else len(argv)
    head, tail, need = list(argv[:split]), argv[split:], None
    for i, a in enumerate(head):
        if a.startswith("--need="):
            need = a.split("=", 1)[1]
            del head[i]
            break
        if a == "--need" and i + 1 < len(head):
            need = head[i + 1]
            del head[i:i + 2]
            break
    return need, head + tail


def needs(capability, argv):
    """The complete cross-host request: one machine-readable stdout line, exit 5."""
    request = {"capability": capability, "ref": head_ref(),
               "argv": ["python", ".agents/skills/execute/machine.py", *argv]}
    print("NEEDS " + json.dumps(request), flush=True)
    return NEEDS_EXIT


def missing_capability(kind, need, running=False, here=False):
    """None when this host may run the kind; otherwise the capability another host must provide."""
    if need is not None and need not in CAPABILITIES:
        raise ValueError(f"unknown capability {need}; capabilities: {', '.join(CAPABILITIES)}")
    wanted = need or KIND_NEEDS.get(kind)
    if wanted and not has_capability(wanted):
        return wanted
    if running and not here and kind in APPLIANCE_KINDS and os.environ.get("PE_HOST_ROLE") == "appliance":
        return "linux"
    return None


def safe_admit(kind, as_json):
    # A failed reading is a HOLD, never a crash: a caller that misses the exit code must not start unadmitted.
    # The process dump can be cut short when a process exits mid-enumeration (JSONDecodeError seen 2026-11-10).
    try:
        return admit(kind, as_json)
    except Exception as e:
        msg = f"HOLD {kind}: reading failed ({type(e).__name__}: {e}); retry admit in a minute"
        print(json.dumps({"verdict": "HOLD", "kind": kind, "error": msg}) if as_json else msg)
        return 3


def admit(kind, as_json):
    if kind not in FLOORS_GIB:
        print(f"unknown kind {kind}; kinds: {', '.join(FLOORS_GIB)}")
        return 2
    # Owner, 2026-11-10: a full suite runs on a merged tip, in the thread that owns it, never inside a writing child. 58% of child tool
    # time in the kernel crusade was tests on code still churning. A delegated child runs touched tests (kind light).
    # 2026-11-14: a child whose brief names it the owner of a suite passes --owns-suite: the integrator of a run, or a
    # measurement or a release check outside one. The rule above still binds every writing child. The flag is a statement,
    # and the lock is `run suite`, where a second suite waits for the first (reservation.py).
    if (kind == "suite" and "--owns-suite" not in sys.argv
            and os.environ.get("T3CODE_THREAD_ID", "").startswith("thread:delegated-task:")):
        print("REFUSE suite: a delegated child runs typecheck and the tests its diff touches (kind light); "
              "a full suite belongs to the child whose brief names it the suite's owner, which passes --owns-suite")
        return 4
    free, total = free_gib()
    procs = processes()
    revits = sum(1 for p in procs if p["name"] == "revit")
    by = {}
    for p in procs:
        c, g = by.get(p["name"], (0, 0.0))
        by[p["name"]] = (c + 1, g + p["gib"])
    top = sorted(by.items(), key=lambda kv: -kv[1][1])[:6]
    floor = FLOORS_GIB[kind]
    reasons = []
    if free < floor:
        reasons.append(f"free {free:.1f} GiB under the {kind} floor {floor} GiB")
    if free < STOP_GIB:
        reasons.append(f"free {free:.1f} GiB under the stop floor {STOP_GIB} GiB")
    verdict = "HOLD" if reasons else "ADMIT"
    stoppable = sorted((p for p in procs if p["stoppable"]), key=lambda p: -p["gib"])[:5]
    reading = {
        "verdict": verdict, "kind": kind, "free_gib": round(free, 1), "total_gib": round(total, 1),
        "revit": revits, "reasons": reasons,
        "top": [{"name": n, "count": c, "gib": round(g, 1)} for n, (c, g) in top],
        "stoppable": [{k: p[k] for k in ("pid", "kind", "gib", "age_min", "checkout")} for p in stoppable],
    }
    if as_json:
        print(json.dumps(reading))
    else:
        print(f"{verdict} {kind}: free {free:.1f} of {total:.1f} GiB, Revit {revits}. " + "; ".join(reasons))
        print("holders: " + ", ".join(f"{n} x{c} {g:.1f} GiB" for n, (c, g) in top))
        if verdict == "HOLD" and kind == "revit-drive" and revits:
            print("if that Revit is your own warm session, ask for `browser`: its floor covers the host, web and Chrome you still need")
        if verdict == "HOLD" and stoppable:
            print("stoppable, biggest first (python machine.py who for all): " + ", ".join(
                f"pid {p['pid']} {p['kind']} {p['gib']} GiB {p['age_min']} min {p['checkout'] or '-'}" for p in stoppable))
    return 0 if verdict == "ADMIT" else 3


def who(show_all, as_json):
    procs = [p for p in processes() if show_all or p["kind"] != "other"]
    procs.sort(key=lambda p: -p["gib"])
    if as_json:
        print(json.dumps(procs))
        return 0
    free, total = free_gib()
    print(f"free {free:.1f} of {total:.1f} GiB. stoppable = a dev server, test worker, codegen, build server or agent browser; "
          "the rest are never stopped by this tool.")
    print(f"{'pid':>6} {'kind':<14} {'GiB':>5} {'min':>5} {'stop':<4} {'checkout':<40} command")
    for p in procs:
        tail = p["cmd"][-90:] if len(p["cmd"]) > 90 else p["cmd"]
        print(f"{p['pid']:>6} {p['kind']:<14} {p['gib']:>5.2f} {str(p['age_min'] if p['age_min'] is not None else '?'):>5} "
              f"{'yes' if p['stoppable'] else 'no':<4} {p['checkout'][:40]:<40} {tail}")
    return 0


def stop(pids):
    procs = {p["pid"]: p for p in processes()}
    os.makedirs(os.path.dirname(RECEIPTS), exist_ok=True)
    caller = os.environ.get("T3CODE_THREAD_ID", "")
    rc = 0
    for pid in pids:
        p = procs.get(pid)
        if p is None:
            print(f"pid {pid}: not running")
            continue
        if not p["stoppable"]:
            print(f"pid {pid}: refused, {p['kind']} is never stopped by this tool ({p['name']})")
            rc = 3
            continue
        # Build servers too: `dotnet build-server shutdown` stops every server on the machine, not this pid.
        if os.name == "nt":
            res = subprocess.run(
                ["taskkill", "/PID", str(pid), "/T", "/F"],
                capture_output=True, text=True,
                creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0),
            )
            how = "taskkill /T /F"
            ok = res.returncode in (0, 128)  # 128: already gone, usually taken with its parent's tree
            out = (res.stdout + res.stderr).strip()[:200]
        else:
            how = "SIGTERM"
            out = ""
            try:
                os.kill(pid, signal.SIGTERM)
                deadline = time.monotonic() + 2.0
                while time.monotonic() < deadline:
                    try:
                        os.kill(pid, 0)
                        time.sleep(0.05)
                    except ProcessLookupError:
                        break
                else:
                    os.kill(pid, signal.SIGKILL)
                    how = "SIGKILL"
                ok = True
            except ProcessLookupError:
                ok = True
            except OSError as error:
                ok = False
                out = str(error)[:200]
        receipt = {"at": dt.datetime.now(dt.timezone.utc).isoformat(), "caller": caller, "pid": pid, "kind": p["kind"],
                   "gib": p["gib"], "age_min": p["age_min"], "checkout": p["checkout"], "cmd": p["cmd"][:300],
                   "how": how, "ok": ok, "out": out}
        with open(RECEIPTS, "a", encoding="utf-8") as f:
            f.write(json.dumps(receipt) + "\n")
        print(f"pid {pid}: {'stopped' if ok else 'FAILED'} {p['kind']} {p['gib']} GiB {p['checkout'] or '-'} via {how}")
        rc = rc or (0 if ok else 1)
    print(f"receipts: {RECEIPTS}")
    return rc


def main():
    sys.stdout.reconfigure(encoding="utf-8", errors="replace")  # a piped stdout is cp1252, and command lines are not
    argv = sys.argv[1:]
    if argv and argv[0] == "run":
        import sqlite3
        try:
            need, run_argv = take_need(argv[1:])
            split = run_argv.index("--") if "--" in run_argv else len(run_argv)
            local_argv = [a for a in run_argv[:split] if a != "--here"] + run_argv[split:]
            missing = missing_capability(local_argv[0] if local_argv else "", need, running=True,
                                         here="--here" in run_argv[:split])
            if missing:
                return needs(missing, argv)
            from reservation import run
            return run(local_argv)
        except (OSError, ValueError, TimeoutError, sqlite3.Error) as error:
            print(f"HOLD: {error}", file=sys.stderr)
            return 3
    if "--help" in argv or "-h" in argv:
        print(__doc__)
        return 0
    as_json = "--json" in argv
    show_all = "--all" in argv
    try:
        need, argv = take_need(argv)
    except ValueError as error:
        print(error)
        return 2
    args = [a for a in argv if not a.startswith("--")]
    verb = args[0] if args else "admit"
    if verb == "admit" or verb in FLOORS_GIB:
        kind = (args[1] if len(args) > 1 else "suite") if verb == "admit" else verb
        try:
            missing = missing_capability(kind, need)
        except ValueError as error:
            print(error)
            return 2
        if missing:
            return needs(missing, sys.argv[1:])
    if verb == "admit" or verb in FLOORS_GIB:
        from reservation import own_job
        # Only this diagnostic and its children: interpreter exit/timeout closes the job, never SDK services.
        _admission_job = own_job(None)
    if verb == "admit":
        return safe_admit(args[1] if len(args) > 1 else "suite", as_json)
    if verb == "who":
        return who(show_all, as_json)
    if verb == "stop":
        pids = [int(a) for a in args[1:] if a.strip().isdigit()]  # strip: a Git Bash list from Python output ends in \r
        if not pids:
            print("stop needs one or more pids from `who`")
            return 2
        return stop(pids)
    if verb == "prune":
        return prune("--dry" in argv)
    if verb == "selftest":
        with_env = dict(os.environ)
        os.environ["PE_PROTECTED_PROCS"] = "browserx, \\appdock\\"
        try:
            assert classify("chrome", r'"C:\Program Files\BrowserX\chrome.exe" --type=renderer') == ("protected", False)
            assert classify("browserx", "") == ("protected", False)
            assert classify("node", r"C:\Tools\AppDock\node.exe") == ("protected", False)
            assert classify("chrome", r'"C:\Program Files\Google\Chrome\Application\chrome.exe"') == ("bystander", True)
        finally:
            os.environ.clear()
            os.environ.update(with_env)
        assert take_need(["admit", "--need", "linux", "--json"]) == ("linux", ["admit", "--json"])
        assert take_need(["suite", "--need=windows-desk", "--", "x", "--need", "y"]) == ("windows-desk", ["suite", "--", "x", "--need", "y"])
        assert classify("chrome", r'"C:\Program Files\Google\Chrome\Application\chrome.exe" --remote-debugging-port=0') == ("agent-browser", True)
        assert classify("chrome", r'"C:\Program Files\Google\Chrome\Application\chrome.exe"') == ("bystander", True)
        assert classify("chatgpt", "") == ("bystander", True) and classify("zed", "") == ("editor", True)
        assert classify("revit", "")[1] is False and classify("claude", "")[1] is False and classify("svchost", "") == ("other", False)
        print("ok")
        return 0
    if verb in FLOORS_GIB:
        return safe_admit(verb, as_json)
    print(__doc__)
    return 2


if __name__ == "__main__":
    sys.exit(main())
