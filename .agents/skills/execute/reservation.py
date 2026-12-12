"""Cooperative foreground slots on POSIX, plus explicit machine.py envelopes.

Explicit POSIX: a kind memory floor, one host-wide suite lock (flock), and the process group stopped on exit.
Windows, below:

The caller joins a kill-on-close Job BEFORE spawning. Never use this for SDK
sessions or persistent services: their lifecycle authority is elsewhere.
The launched command's exit releases admission; leftover helpers are reported
and stopped by job closure when the coordinator exits.
Only migrated launchers participate. Envelopes are admission estimates, not OS
memory limits; unmanaged work or a job exceeding its envelope can exhaust RAM.
"""
import argparse
from contextlib import contextmanager, nullcontext
import ctypes as c
import hashlib
import json
import math
import os
from pathlib import Path
import shutil
import re
import signal
import sqlite3
import subprocess
import sys
import time
import uuid

GIB = 2**30
# Existing floors minus the four-GiB stop headroom. These are envelopes, not caps.
BUDGETS = {"codegen": 4, "suite": 4, "browser": 4}
ADMIT_ONLY = ("revit-test", "revit-drive")
HEADROOM = 4 * GIB
DEFAULT_WORKERS = 4  # only when the host's CPUs or memory cannot be read
SUITE_LOCK = Path.home() / ".local" / "state" / "pe-tools" / "suite.lock"

if os.name == "nt":
    from ctypes import wintypes as w

    K = c.WinDLL("kernel32", use_last_error=True)
    P = c.WinDLL("psapi", use_last_error=True)

    def api(dll, name, args, result=w.BOOL):
        fn = getattr(dll, name)
        fn.argtypes, fn.restype = args, result
        return fn

    close = api(K, "CloseHandle", [w.HANDLE])
    open_process = api(K, "OpenProcess", [w.DWORD, w.BOOL, w.DWORD], w.HANDLE)
    current_process = api(K, "GetCurrentProcess", [], w.HANDLE)
    times = api(K, "GetProcessTimes", [w.HANDLE] + [c.POINTER(w.FILETIME)] * 4)
    wait_process = api(K, "WaitForSingleObject", [w.HANDLE, w.DWORD], w.DWORD)
    create_job = api(K, "CreateJobObjectW", [c.c_void_p, w.LPCWSTR], w.HANDLE)
    open_job = api(K, "OpenJobObjectW", [w.DWORD, w.BOOL, w.LPCWSTR], w.HANDLE)
    set_job = api(K, "SetInformationJobObject", [w.HANDLE, c.c_int, c.c_void_p, w.DWORD])
    query_job = api(K, "QueryInformationJobObject", [w.HANDLE, c.c_int, c.c_void_p, w.DWORD, c.c_void_p])
    assign_job = api(K, "AssignProcessToJobObject", [w.HANDLE, w.HANDLE])
    in_job = api(K, "IsProcessInJob", [w.HANDLE, w.HANDLE, c.POINTER(w.BOOL)])
    process_image = api(K, "QueryFullProcessImageNameW", [w.HANDLE, w.DWORD, w.LPWSTR, c.POINTER(w.DWORD)])

    def checked(ok):
        if not ok:
            raise c.WinError(c.get_last_error())
        return ok

    class Memory(c.Structure):
        _fields_ = [("length", w.DWORD), ("load", w.DWORD)] + [
            (n, c.c_ulonglong) for n in ("total", "free", "commit_limit", "commit_free", "virtual", "virtual_free", "extended")]

    class Counters(c.Structure):
        _fields_ = [("size", w.DWORD), ("faults", w.DWORD)] + [
            (n, c.c_size_t) for n in ("peak_ws", "ws", "peak_paged", "paged", "peak_nonpaged", "nonpaged", "commit", "peak_commit", "private", "private_ws")] + [("shared_commit", c.c_ulonglong)]

    class Limits(c.Structure):
        _fields_ = [("process_time", c.c_longlong), ("job_time", c.c_longlong), ("flags", w.DWORD),
                    ("min_ws", c.c_size_t), ("max_ws", c.c_size_t), ("active", w.DWORD),
                    ("affinity", c.c_size_t), ("priority", w.DWORD), ("scheduling", w.DWORD)]

    class ExtendedLimits(c.Structure):
        _fields_ = [("basic", Limits), ("io", c.c_ulonglong * 6)] + [
            (n, c.c_size_t) for n in ("process_limit", "job_limit", "peak_process", "peak_job")]

    memory_status = api(K, "GlobalMemoryStatusEx", [c.POINTER(Memory)])
    memory_info = api(P, "GetProcessMemoryInfo", [w.HANDLE, c.POINTER(Counters), w.DWORD])


def posix_available_bytes():
    meminfo = Path("/proc/meminfo")
    if meminfo.is_file():
        for line in meminfo.read_text(encoding="utf-8", errors="replace").splitlines():
            if line.startswith("MemAvailable:"):
                return int(line.split()[1]) * 1024
    return None


def capacity():
    if os.name != "nt":
        avail = posix_available_bytes()
        if avail is None:
            return 64 * GIB, 64 * GIB
        return avail, avail
    m = Memory()
    m.length = c.sizeof(m)
    checked(memory_status(c.byref(m)))
    return m.free, m.commit_free


def identity(pid):
    handle = open_process(0x101000, False, pid)
    if not handle:
        if c.get_last_error() == 87:  # no such process; access denied is not death
            return None
        raise c.WinError(c.get_last_error())
    try:
        if wait_process(handle, 0) == 0:
            return None
        values = [w.FILETIME() for _ in range(4)]
        checked(times(handle, *(c.byref(v) for v in values)))
        return (values[0].dwHighDateTime << 32) | values[0].dwLowDateTime
    finally:
        close(handle)


def job_pids(handle):
    # Fail closed on an unexpectedly large job, rather than miss its consumption.
    ids = c.create_string_buffer(65536)
    checked(query_job(handle, 3, ids, len(ids), None))
    count = w.DWORD.from_buffer(ids, 4).value
    return list((c.c_size_t * count).from_buffer(ids, 8))


def job_survivors(name):
    handle = checked(open_job(4, False, name))
    try:
        survivors = []
        for pid in job_pids(handle):
            if pid == os.getpid():
                continue
            ph = open_process(0x101000, False, pid)
            if not ph:
                if c.get_last_error() == 87:
                    continue
                survivors.append(dict(pid=pid, name='unknown (access denied)'))
                continue
            try:
                if wait_process(ph, 0) == 0:
                    continue
                image = c.create_unicode_buffer(32768)
                size = w.DWORD(len(image))
                name_ok = process_image(ph, 0, image, c.byref(size))
                survivors.append(dict(pid=pid, name=Path(image.value).name if name_ok else 'unknown'))
            finally:
                close(ph)
        return survivors
    finally:
        close(handle)


def job_read(name):
    handle = open_job(4, False, name)  # JOB_OBJECT_QUERY
    if not handle:
        if c.get_last_error() == 2:
            return 0, 0, 0, 0
        raise c.WinError(c.get_last_error())
    try:
        pids = job_pids(handle)
        ws = private = 0
        for pid in pids:
            ph = open_process(0x410, False, pid)
            if not ph:
                if c.get_last_error() == 87:
                    continue
                raise c.WinError(c.get_last_error())
            try:
                m = Counters()
                m.size = c.sizeof(m)
                if not memory_info(ph, c.byref(m), m.size):
                    error = c.get_last_error()
                    # A job member may exit between enumeration and this reading.
                    if identity(pid) is None:
                        continue
                    raise c.WinError(error)
                # EX2's private WS excludes shared DLL/mapped pages credited by other jobs.
                ws += m.private_ws
                private += m.private
            finally:
                close(ph)
        limits = ExtendedLimits()
        checked(query_job(handle, 9, c.byref(limits), c.sizeof(limits), None))
        return len(pids), ws, private, limits.peak_job
    finally:
        close(handle)


def own_job(name):
    if os.name != "nt":
        return None
    handle = checked(create_job(None, name))
    limits = ExtendedLimits()
    limits.basic.flags = 0x2000  # KILL_ON_JOB_CLOSE, no breakaway permitted
    try:
        checked(set_job(handle, 9, c.byref(limits), c.sizeof(limits)))
        checked(assign_job(handle, current_process()))
    except BaseException:
        close(handle)
        raise
    # Intentionally keep the only owning handle until interpreter exit. Closing it
    # here would kill this supervisor too. Descendants inherit job membership.
    return handle


@contextmanager
def state(home, deadline):
    home.mkdir(parents=True, exist_ok=True)
    database = sqlite3.connect(home / "reservations.sqlite3", timeout=max(0, deadline-time.monotonic()))
    try:
        database.execute("CREATE TABLE IF NOT EXISTS reservations (id INTEGER PRIMARY KEY CHECK(id=1), body TEXT NOT NULL)")
        database.execute("BEGIN IMMEDIATE")
        saved = database.execute("SELECT body FROM reservations WHERE id=1").fetchone()
        rows = json.loads(saved[0]) if saved else []
        validate_rows(rows)
        yield rows
        validate_rows(rows)
        body = json.dumps(rows)
        if not saved or saved[0] != body:
            database.execute("INSERT OR REPLACE INTO reservations VALUES (1, ?)", (body,))
        database.commit()
    finally:
        database.close()  # rolls back on cancellation/crash; the OS releases the lock


def validate_rows(rows):
    keys = {"id", "pid", "created", "checkout", "thread", "kind", "budget", "running", "deadline", "job"}
    seen = set()
    if type(rows) is not list:
        raise ValueError("invalid reservation state: expected rows")
    for row in rows:
        if type(row) is not dict or row.keys() != keys:
            raise ValueError("invalid reservation row fields")
        valid = (
            type(row["id"]) is str and re.fullmatch(r"[0-9a-f]{32}", row["id"]) is not None
            and type(row["pid"]) is int and 0 < row["pid"] < 2**32
            and type(row["created"]) is int and 0 < row["created"] < 2**64
            and type(row["kind"]) is str and row["kind"] in BUDGETS
            and type(row["budget"]) is int and 0 < row["budget"] == int(BUDGETS[row["kind"]] * GIB)
            and type(row["running"]) is bool
            and type(row["deadline"]) in (float, int) and 0 <= row["deadline"] <= 2**63 and math.isfinite(row["deadline"])
            and type(row["checkout"]) is str and 0 < len(row["checkout"]) <= 32767
            and Path(row["checkout"]).is_absolute()
            and type(row["thread"]) is str and len(row["thread"]) <= 4096
            and row["job"] == "Local\\Pe.Tools.reservation." + row["id"]
        )
        if not valid or row["id"] in seen:
            raise ValueError("invalid reservation row values or duplicate identity")
        seen.add(row["id"])


def sweep(rows):
    # Never recover by age alone: a running command can legitimately be old.
    for row in rows[:]:
        if not row["running"] and time.monotonic() >= row["deadline"]:
            rows.remove(row)
        elif identity(row["pid"]) != row["created"] and job_read(row["job"])[0] == 0:
            rows.remove(row)


def fits(free, commit, rows, budget, headroom=HEADROOM):
    physical_debt = commit_debt = 0
    for row in rows:
        if row["running"]:
            _, ws, private, _ = job_read(row["job"])
            physical_debt += max(0, row["budget"] - ws)
            commit_debt += max(0, row["budget"] - private)
    return free - physical_debt >= budget + headroom and commit - commit_debt >= budget + headroom


def host_cpus():
    try:
        return len(os.sched_getaffinity(0))
    except (AttributeError, OSError):
        return os.cpu_count()


def host_mem_gib():
    if os.name == "nt":
        m = Memory()
        m.length = c.sizeof(m)
        checked(memory_status(c.byref(m)))
        return m.total / GIB
    if hasattr(os, "sysconf") and "SC_PHYS_PAGES" in os.sysconf_names:
        return os.sysconf("SC_PHYS_PAGES") * os.sysconf("SC_PAGE_SIZE") / GIB
    return None


def decimal(raw):
    """Match the ASCII safe-integer worker count grammar used by local-workers.ts."""
    text = (raw or "").strip()
    if re.fullmatch(r"[0-9]+", text):
        significant = text.lstrip("0") or "0"
        if len(significant) > 16:
            return None
        value = int(significant)
        if value <= 2**53 - 1:
            return value
    return None


def worker_cap(cpus=None, mem_gib=None, env=None):
    """The one local Vitest worker cap: PE_LOCAL_MAX_WORKERS wins (0 = uncapped), else
    half the CPUs bounded by one worker per 4 GiB, never under 2 (2026-12-03: 23 workers pinned a desk CPU)."""
    explicit = decimal((os.environ if env is None else env).get("PE_LOCAL_MAX_WORKERS"))
    if explicit is not None:
        return explicit
    cpus = host_cpus() if cpus is None else cpus
    mem_gib = host_mem_gib() if mem_gib is None else mem_gib
    if not cpus or not mem_gib:
        return DEFAULT_WORKERS
    return max(2, min(cpus // 2, int(mem_gib // 4)))


def cap_local_workers(command, env):
    """Export the worker cap every Vite config reads, and pass it to a direct Vitest call."""
    env = dict(env)
    cap = worker_cap(env=env)
    env["PE_LOCAL_MAX_WORKERS"] = str(cap)
    if cap <= 0:
        return list(command), env
    cmd = list(command)
    if any(arg.startswith(("--maxWorkers", "--max-workers", "--poolOptions")) for arg in cmd):
        return cmd, env
    head_name = Path(cmd[0]).name.lower() if cmd else ""
    is_vitest = "vitest" in head_name or (head_name in ("vp", "vp.exe") and len(cmd) > 1 and cmd[1] == "test")
    if is_vitest:
        cmd.append(f"--maxWorkers={cap}")
    return cmd, env


def run(argv):
    parser = argparse.ArgumentParser(description=__doc__, epilog="admit-only: " + ", ".join(ADMIT_ONLY)
                                     + "; pe-revit session owns SDK lifetimes, outside this kill-on-close job")
    parser.add_argument("kind", choices=["light", *BUDGETS, *ADMIT_ONLY])
    parser.add_argument("--wait", type=float, default=60, help="queue deadline in seconds, 0..600")
    parser.add_argument("--owns-suite", action="store_true")
    parser.add_argument("--home", type=Path)
    parser.add_argument("--receipt", type=Path)
    split = argv.index("--") if "--" in argv else len(argv)
    options = parser.parse_args(argv[:split])
    if options.kind in ADMIT_ONLY:
        print(f"REFUSE {options.kind}: admit-only; pe-revit session owns SDK lifetimes, outside this kill-on-close job", file=sys.stderr)
        return 4
    command = argv[split + 1:]
    if not command or not 0 <= options.wait <= 600:
        parser.error("needs -- command and a wait between 0 and 600 seconds")
    if options.kind == "suite" and not options.owns_suite and os.environ.get("T3CODE_THREAD_ID", "").startswith("thread:delegated-task:"):
        print("REFUSE suite: a delegated child runs a full suite only when its brief names it the owner, and then passes --owns-suite", file=sys.stderr)
        return 4
    # Strip Windows .exe suffix on POSIX so cross-OS scripts (e.g. ts/package.json codegen) work unmodified.
    if os.name != "nt" and command[0].lower().endswith(".exe") and Path(command[0]).name == command[0]:
        command[0] = command[0][:-4]
    # Executable argv only: list2cmdline cannot escape cmd.exe shell syntax.
    executable = shutil.which(command[0])
    if executable is None:
        raise FileNotFoundError(command[0])
    command[0] = executable
    # TODO: T-MACH: this refuses `npx <tool>`, the form a writer reaches for first (npx is a .cmd on Windows).
    # The words name pnpm only. Name the direct form for a package bin too (node node_modules/<pkg>/bin/<tool>).
    if executable.lower().endswith((".cmd", ".bat")):
        raise ValueError("batch forwarding is unsupported; invoke an executable or node <pnpm.cjs> directly")
    if options.kind == "light":
        capped, capped_env = cap_local_workers(command, os.environ)
        return subprocess.call(capped, env=capped_env)
    if os.name != "nt":
        return run_posix(options, command)
    inherited = os.environ.get("PE_MACHINE_RESERVATION_JOB")
    if inherited:
        inherited_home = os.environ.get("PE_MACHINE_RESERVATION_HOME")
        if not inherited_home or not Path(inherited_home).is_absolute():
            raise ValueError("inherited reservation needs its coordinator namespace")
        home = Path(inherited_home).resolve()
        if options.home is not None and options.home.resolve() != home:
            raise ValueError("nested commands cannot change the coordinator namespace")
        with state(home, time.monotonic() + options.wait) as rows:
            row = next((r for r in rows if r["job"] == inherited and r["running"]), None)
            if row is None or row["kind"] != options.kind or identity(row["pid"]) != row["created"]:
                raise ValueError("inherited reservation has no matching running owner")
            handle = checked(open_job(4, False, inherited))
            owner = None
            try:
                owner = checked(open_process(0x1000, False, row["pid"]))
                member, owner_member = w.BOOL(), w.BOOL()
                checked(in_job(current_process(), handle, c.byref(member)))
                checked(in_job(owner, handle, c.byref(owner_member)))
                if not member.value or not owner_member.value:
                    raise ValueError("inherited reservation does not contain caller and owner")
                if not fits(*capacity(), rows, 0):
                    raise ValueError("inherited reservation capacity is no longer available")
            finally:
                if owner:
                    close(owner)
                close(handle)
        # Reuse exactly the verified outer envelope, never another waiting reservation.
        capped, capped_env = cap_local_workers(command, os.environ)
        return subprocess.call(capped, env=capped_env)
    options.home = (options.home or Path(os.environ["LOCALAPPDATA"]) / "Positive Energy/Pe.Tools/machine-reservations-v1").resolve()
    started = time.monotonic()
    deadline = started + options.wait
    row = {"id": uuid.uuid4().hex, "pid": os.getpid(), "created": identity(os.getpid()),
           "checkout": str(Path.cwd().resolve()), "thread": os.environ.get("T3CODE_THREAD_ID", ""),
           "kind": options.kind, "budget": int(BUDGETS[options.kind] * GIB), "running": False, "deadline": deadline}
    row["job"] = "Local\\Pe.Tools.reservation." + row["id"]
    # This self-containing job closes the spawn/crash gap without suspended or orphan processes.
    job = own_job(row["job"])
    setup_done = time.monotonic()
    admitted = None
    peak_ws = peak_commit = 0
    result = 3
    command_finished = False
    survivors = []
    signal.signal(signal.SIGTERM, lambda *_: sys.exit(130))
    try:
        while True:
            with state(options.home, max(deadline, time.monotonic() + 0.1)) as rows:
                sweep(rows)
                if not any(r["id"] == row["id"] for r in rows):
                    rows.append(row)
                suite_busy = any(r["running"] and r["kind"] == "suite" for r in rows)
                # A second suite waits without blocking ready drivers or codegen.
                first = next((r for r in rows if not r["running"] and not (r["kind"] == "suite" and suite_busy)), None)
                free, commit = capacity()
                within_wait = options.wait == 0 or time.monotonic() < deadline
                if within_wait and first and first["id"] == row["id"] and fits(free, commit, rows, row["budget"]):
                    next(r for r in rows if r["id"] == row["id"])["running"] = True
                    row["running"] = True
                    admitted = time.monotonic()
            if admitted is not None:
                break
            if time.monotonic() >= deadline:
                print("HOLD: queue deadline expired; no process launched", file=sys.stderr)
                return 3
            time.sleep(min(0.1, max(0, deadline - time.monotonic())))
        capped, capped_env = cap_local_workers(
            command,
            {**os.environ, "PE_MACHINE_RESERVATION_JOB": row["job"],
             "PE_MACHINE_RESERVATION_HOME": str(options.home)},
        )
        child = subprocess.Popen(capped, env=capped_env)
        while True:
            if child.poll() is not None:
                command_finished = True
                result = child.returncode
                # Bounded commands own completion. Helpers remain in the kill-on-close job,
                # but neither surviving helpers nor stale job counts may hold the suite lock.
                try:
                    survivors = job_survivors(row["job"])
                    if survivors:
                        print("command exited; remaining job members (stopped on coordinator exit): "
                              + json.dumps(survivors), file=sys.stderr)
                except OSError as error:
                    print(f"command exited; survivor reading failed: {error}", file=sys.stderr)
                return result
            _, ws, private, peak = job_read(row["job"])
            peak_ws = max(peak_ws, ws)
            peak_commit = max(peak_commit, peak, private)
            time.sleep(0.05)
    except (KeyboardInterrupt, SystemExit):
        result = 130
        raise
    finally:
        finished = time.monotonic()
        # A cancelled/crashed supervisor leaves its row until its job is empty.
        # OS handle closure kills only its own descendants, then the next reader sweeps it.
        if command_finished or job_read(row["job"])[0] <= 1:
            with state(options.home, time.monotonic() + 2) as rows:
                rows[:] = [r for r in rows if r["id"] != row["id"]]
        if options.receipt:
            options.receipt.parent.mkdir(parents=True, exist_ok=True)
            ended = time.monotonic()
            options.receipt.write_text(json.dumps({**row, "result": result, "survivors": survivors,
                "setup_s": setup_done - started,
                "queue_s": (admitted or finished) - setup_done,
                "execution_s": finished - admitted if admitted else 0, "cleanup_s": ended - finished,
                "wall_s": ended - started, "peak_private_ws_bytes": peak_ws,
                "peak_private_bytes": peak_commit}), encoding="utf-8")


@contextmanager
def suite_lock(path, deadline):
    """One host-wide suite at a time on POSIX; the OS drops the lock when its holder dies."""
    import fcntl
    path.parent.mkdir(parents=True, exist_ok=True)
    with open(path, "a") as handle:
        while True:
            try:
                fcntl.flock(handle, fcntl.LOCK_EX | fcntl.LOCK_NB)
                break
            except BlockingIOError:
                if time.monotonic() >= deadline:
                    raise TimeoutError(f"another suite holds {path}; no process launched") from None
                time.sleep(0.25)
        try:
            yield
        finally:
            fcntl.flock(handle, fcntl.LOCK_UN)


def run_posix(options, command):
    """POSIX heavy-command runner: serializes suites, checks the kind's memory floor, caps workers, cleans the process group."""
    deadline = time.monotonic() + options.wait
    floor = HEADROOM + BUDGETS[options.kind] * GIB
    lock = suite_lock(options.home / "suite.lock" if options.home else SUITE_LOCK, deadline) if options.kind == "suite" else nullcontext()
    with lock:
        while True:
            free, _ = capacity()
            if free >= floor:
                break
            if time.monotonic() >= deadline:
                print(f"HOLD: free memory {free / GIB:.1f} GiB under the {options.kind} floor {floor / GIB:.1f} GiB", file=sys.stderr)
                return 3
            time.sleep(min(0.25, max(0, deadline - time.monotonic())))
        capped, capped_env = cap_local_workers(command, os.environ)
        child = subprocess.Popen(capped, env=capped_env, start_new_session=True)
        try:
            return child.wait()
        finally:
            try:
                os.killpg(child.pid, signal.SIGTERM)
            except ProcessLookupError:
                pass


LAUNCH_LABELS = ("verify", "gate", "test", "codegen", "tlc", "setup")
GRANT_ENV, HOME_ENV, DEPTH_ENV = "PE_HEAVY_GRANT", "PE_HEAVY_HOME", "PE_HEAVY_DEPTH"
WAIT_ENV = "PE_HEAVY_WAIT"
CANCEL_SIGNALS = (signal.SIGINT, signal.SIGTERM)
_UNSET = object()


def heavy_slots(cpus=None, env=None):
    """Concurrent heavy commands per user: a positive PE_HEAVY_SLOTS, else max(1, cpus // 8)."""
    configured = decimal((os.environ if env is None else env).get("PE_HEAVY_SLOTS"))
    if configured:
        return configured
    cpus = host_cpus() if cpus is None else cpus
    return max(1, (cpus or 8) // 8)


def read_linux_cpu_psi(path=Path("/proc/pressure/cpu")):
    """(some avg10, some avg60) percentages from Linux PSI, or None."""
    try:
        text = Path(path).read_text(encoding="utf-8", errors="replace")
    except OSError:
        return None
    for line in text.splitlines():
        if line.startswith("some "):
            fields = dict(part.split("=", 1) for part in line.split()[1:] if "=" in part)
            try:
                return float(fields["avg10"]), float(fields["avg60"])
            except (KeyError, ValueError):
                return None
    return None


def pressure_scale(platform=None, cpus=None, psi=_UNSET, loadavg=_UNSET):
    """Worker scale in [0.25, 1.0]: Linux CPU PSI some max(avg10, avg60) 10% -> 1.0 to 40% -> 0.25;
    else load average per CPU 0.5 -> 1.0 to 1.5 -> 0.25; neutral when neither is readable."""
    plat = sys.platform if platform is None else platform
    if plat.startswith("linux"):
        reading = read_linux_cpu_psi() if psi is _UNSET else psi
        if reading is not None:
            return 1.0 - 0.75 * min(1.0, max(0.0, (max(reading) - 10.0) / 30.0))
    if loadavg is _UNSET:
        try:
            loadavg = os.getloadavg()
        except (AttributeError, OSError):
            loadavg = None
    cpus = host_cpus() if cpus is None else cpus
    if loadavg is None or not cpus:
        return 1.0
    return 1.0 - 0.75 * min(1.0, max(0.0, max(loadavg[0], loadavg[1]) / cpus - 0.5))


def heavy_wait(raw):
    try:
        wait = float(raw)
        if math.isfinite(wait) and wait >= 0:
            return wait
    except ValueError:
        pass
    raise ValueError(f"{WAIT_ENV}/--wait must be finite nonnegative seconds")


def heavy_home_path(env):
    return Path(env.get(HOME_ENV) or Path.home() / ".local" / "state" / "pe-tools" / "heavy").resolve()


def heavy_home(env):
    home = heavy_home_path(env)
    home.mkdir(parents=True, exist_ok=True, mode=0o700)
    return home


@contextmanager
def pool_transaction(home):
    import fcntl

    fd = os.open(home / "pool.lock", os.O_RDWR | os.O_CREAT | os.O_CLOEXEC, 0o600)
    try:
        fcntl.flock(fd, fcntl.LOCK_EX)
        yield
    finally:
        os.close(fd)


def pool_limits(home, env):
    """The first launch fixes both limits for this namespace. Called inside pool_transaction."""
    config = home / "pool.json"
    try:
        limits = json.loads(config.read_bytes())
    except FileNotFoundError:
        limits = [heavy_slots(env=env), worker_cap(env=env) or worker_cap(env={})]
        pending = home / "pool.json.tmp"
        fd = os.open(pending, os.O_WRONLY | os.O_CREAT | os.O_TRUNC | os.O_CLOEXEC, 0o600)
        with os.fdopen(fd, "w", encoding="utf-8") as file:
            json.dump(limits, file)
        pending.replace(config)
    if not (isinstance(limits, list) and len(limits) == 2
            and all(type(n) is int and n > 0 for n in limits)):
        raise ValueError(f"{config} must be [slots, workers] with two positive integers; "
                         "stop the pool's supervisors and remove only that file")
    return limits


def slot_file(home, index):
    return home / f"slot-{index}.lock"


def slot_holder(path):
    """Read the published row only while inside pool_transaction."""
    import fcntl

    try:
        fd = os.open(path, os.O_RDONLY | os.O_CLOEXEC)
    except FileNotFoundError:
        return None
    try:
        try:
            fcntl.flock(fd, fcntl.LOCK_SH | fcntl.LOCK_NB)
        except BlockingIOError:
            return json.loads(os.read(fd, 4096))
        return None
    finally:
        os.close(fd)


def describe_holder(row, now):
    age = max(0, now - int(row.get("since", now)))
    return (f"{row['label']} (pid {row['pid']}, held {age // 60}m{age % 60:02d}s, "
            f"checkout {row['checkout']})")


def held_slots(home, slots):
    rows = {}
    for path in home.glob("slot-*.lock"):
        index = decimal(path.stem.removeprefix("slot-"))
        if index is not None and index < slots and (row := slot_holder(path)) is not None:
            rows[index] = row
    return rows


def publish_slot(path, label, rows, slots, budget, ceiling, checkout):
    """Claim a free slot and stamp it before any reader can see this flock."""
    import fcntl

    fd = os.open(path, os.O_RDWR | os.O_CREAT | os.O_CLOEXEC, 0o600)
    try:
        fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
        os.fchmod(fd, 0o600)
        remaining = budget - sum(row["workers"] for row in rows.values())
        workers = max(1, math.floor(min(budget // slots, remaining) * pressure_scale()))
        if ceiling:
            workers = min(ceiling, workers)
        pid, nonce = os.getpid(), uuid.uuid4().hex
        row = dict(label=label, nonce=nonce, workers=workers, checkout=checkout,
                   pid=pid, since=int(time.time()))
        data = json.dumps(row).encode("utf-8")
        os.ftruncate(fd, 0)
        if os.write(fd, data) != len(data):
            raise OSError("short write to the heavy slot file")
        return fd, pid, nonce, workers
    except BaseException:
        os.close(fd)
        raise


def acquire(label, home, env, wait, check_cancelled):
    deadline = time.monotonic() + wait
    next_status = 0.0
    checkout = hashlib.sha256(os.fsencode(Path.cwd())).hexdigest()[:12]
    ceiling = decimal(env.get("PE_LOCAL_MAX_WORKERS"))
    while True:
        check_cancelled()
        with pool_transaction(home):
            slots, budget = pool_limits(home, env)
            rows = held_slots(home, slots)
            if len(rows) < slots:
                index = next(i for i in range(slots) if i not in rows)
                fd, pid, nonce, workers = publish_slot(
                    slot_file(home, index), label, rows, slots, budget, ceiling, checkout,
                )
                return fd, f"{index}:{pid}:{nonce}", workers
        wall = int(time.time())
        names = ", ".join(describe_holder(rows[i], wall) for i in sorted(rows))
        now = time.monotonic()
        if now >= deadline:
            raise TimeoutError(f"{WAIT_ENV}/--wait={wait:g}s expired; heavy slots held by {names}; "
                               "`reservation.py status` lists holders, PE_HEAVY=off bypasses admission")
        if now >= next_status:
            print(f"heavy slot: waiting for {names}; up to {deadline - now:.0f} s more "
                  "(PE_HEAVY=off bypasses admission)", file=sys.stderr, flush=True)
            next_status = now + 60
        time.sleep(min(0.2, deadline - now))


def reuse_grant(env):
    home = Path(env.get(HOME_ENV, ""))
    match = re.fullmatch(r"([0-9]{1,16}):([0-9]{1,16}):([0-9a-f]{32})", env[GRANT_ENV])
    if not match or not home.is_absolute():
        raise ValueError(f"malformed {GRANT_ENV}/{HOME_ENV}")
    depth = decimal(env.get(DEPTH_ENV)) or 0
    if depth >= 16:
        raise ValueError(f"{depth} nested heavy launches; a launcher is re-entering itself")
    index, pid, nonce = match.groups()
    with pool_transaction(home):
        row = slot_holder(slot_file(home, int(index)))
        if row is None or (row["pid"], row["nonce"]) != (int(pid), nonce):
            raise ValueError(f"stale {GRANT_ENV}; unset it to launch fresh")
    return {**env, DEPTH_ENV: str(depth + 1), "PE_LOCAL_MAX_WORKERS": str(row["workers"])}


class LaunchCancelled(Exception):
    pass


def exit_status(code):
    return code if code >= 0 else 128 - code


def supervise(command, env, check_cancelled):
    """Supervise the foreground child. Descendants have their own lifecycle owners."""
    check_cancelled()
    child = subprocess.Popen(command, env=env)
    while True:
        try:
            check_cancelled()
        except LaunchCancelled as error:
            signum, = error.args
            try:
                child.send_signal(signum)
                child.wait(timeout=5)
            except subprocess.TimeoutExpired:
                child.kill()
                child.wait()
            return 128 + signum
        try:
            return exit_status(child.wait(timeout=0.1))
        except subprocess.TimeoutExpired:
            pass


def launch(argv, parent):
    """reservation.py run <label> [--wait S] -- <command...>."""
    parser = argparse.ArgumentParser(prog="reservation.py run")
    parser.add_argument("label", choices=LAUNCH_LABELS)
    parser.add_argument("--wait", help=f"slot wait in seconds ({WAIT_ENV}, default 3600)")
    split = argv.index("--") if "--" in argv else len(argv)
    options = parser.parse_args(argv[:split])
    command = argv[split + 1:]
    if not command:
        parser.error("needs -- <command...>")
    env = dict(os.environ)
    if os.name == "nt" or env.get("CI") or env.get("PE_HEAVY") == "off":
        env.pop(GRANT_ENV, None)
        env.pop(DEPTH_ENV, None)
        if os.name != "nt":
            os.execvpe(command[0], command, env)
        return exit_status(subprocess.call(command, env=env))
    raw_wait = options.wait if options.wait is not None else env.get(WAIT_ENV, "3600")
    wait = heavy_wait(raw_wait)

    cancel = None

    def request_cancel(signum, _frame):
        nonlocal cancel
        if cancel is None:
            cancel = signum

    def check_cancelled():
        if cancel is not None:
            raise LaunchCancelled(cancel)
        if os.getppid() != parent:
            raise LaunchCancelled(signal.SIGTERM)

    for sig in CANCEL_SIGNALS:
        signal.signal(sig, request_cancel)
    check_cancelled()
    if GRANT_ENV in env:
        nested_env = reuse_grant(env)
        check_cancelled()
        os.execvpe(command[0], command, nested_env)

    home = heavy_home(env)
    fd, grant, workers = acquire(options.label, home, env, wait, check_cancelled)
    try:
        env.update({GRANT_ENV: grant, HOME_ENV: str(home), DEPTH_ENV: "1",
                    "PE_LOCAL_MAX_WORKERS": str(workers)})
        return supervise(command, env, check_cancelled)
    finally:
        os.close(fd)


def status(env):
    """reservation.py status: read-only view of the heavy pool. Never initialises it."""
    home = heavy_home_path(env)
    if not (home / "pool.json").is_file():
        print(f"heavy pool {home}: not initialised (the first launch records its limits)")
        return 0
    with pool_transaction(home):
        slots, budget = pool_limits(home, env)
        rows = held_slots(home, slots)
    print(f"heavy pool {home}: {len(rows)}/{slots} slots held, worker budget {budget}")
    now = int(time.time())
    for index in sorted(rows):
        print(f"  slot {index}: {describe_holder(rows[index], now)}, {rows[index]['workers']} workers")
    return 0


if __name__ == "__main__":
    try:
        verb = sys.argv[1] if len(sys.argv) > 1 else ""
        if verb == "status":
            sys.exit(status(dict(os.environ)))
        sys.exit(launch(sys.argv[2:], os.getppid()) if verb == "run" else run(sys.argv[1:]))
    except LaunchCancelled as error:
        sys.exit(128 + error.args[0])
    except (OSError, ValueError, sqlite3.Error) as error:
        print(f"HOLD: {error}", file=sys.stderr)
        sys.exit(3)
