"""Heavy-command admission. One user/machine namespace across all checkouts.

POSIX: a kind memory floor, one host-wide suite lock (flock), and the process group stopped on exit.
POSIX heavy launches (`launch`, called by ts/scripts/launch.ts): one of PE_HEAVY_SLOTS host-wide
slots and a CPU-pressure-sized worker grant, held while the workload lives; see "Heavy launches".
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
    """The one worker-count grammar (ts/tests/local-workers.ts reads the same): ASCII digits, else None."""
    text = (raw or "").strip()
    return int(text) if re.fullmatch(r"[0-9]+", text) else None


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



# ---- Heavy launches -------------------------------------------------------------------------
# ts/scripts/launch.ts is the one entry: `pnpm verify|gate|test|codegen|tla` and `mise run setup`
# reach this before any tool loads. Scope and limits, stated rather than hidden:
# - The pool is per OS user (PE_HEAVY_HOME, default ~/.local/state/pe-tools/heavy). Each caller
#   reads its own PE_HEAVY_SLOTS and starts only while fewer slots than that are held; waiters
#   poll and race, so acquisition is best effort with a deadline, not a queue.
# - CPU pressure is host-wide (Linux PSI, else load averages); cgroup CPU or memory limits are not
#   read. The launcher applies no memory floor: explicit `machine.py run <kind>` keeps those.
# - A slot is an flock on slot-<i>.lock. The workload inherits the locked descriptor, so the slot
#   stays held while any holder of it lives, even if this supervisor dies; it frees on last close.
# - A grant is "<slot>:<nonce>". It is valid only while that slot is locked and its file names that
#   nonce, so a copied or stale grant fails once its owner is gone. No receipt log is kept.
LAUNCH_LABELS = ("verify", "gate", "test", "codegen", "tlc", "setup")
GRANT_ENV, HOME_ENV, DEPTH_ENV = "PE_HEAVY_GRANT", "PE_HEAVY_HOME", "PE_HEAVY_DEPTH"
MAX_DEPTH = 16
DEFAULT_HEAVY_WAIT = 3600.0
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


def grant_workers(env, slots, others, factor):
    """This launch's worker grant. A PE_LOCAL_MAX_WORKERS the caller set wins (0 = uncapped). Else the
    static ceiling is partitioned: at most ceiling // slots, never more than the ceiling minus what live
    holders already hold, scaled by pressure, at least 1. Aggregate grants stay within the ceiling."""
    explicit = decimal(env.get("PE_LOCAL_MAX_WORKERS"))
    if explicit is not None:
        return explicit
    ceiling = worker_cap(env={})
    held = sum(ceiling if h.get("workers") == 0 else int(h.get("workers") or 0) for h in others)
    return max(1, math.floor(min(ceiling // slots, ceiling - held) * factor))


def heavy_home(env):
    """The canonical pool directory, resolved once; descendants receive it in PE_HEAVY_HOME as is."""
    home = Path(env.get(HOME_ENV) or Path.home() / ".local" / "state" / "pe-tools" / "heavy").resolve()
    home.mkdir(parents=True, exist_ok=True, mode=0o700)  # private when created; an existing dir is left as is
    return home


def slot_file(home, index):
    return home / f"slot-{index}.lock"


def holder(path):
    """The metadata a live holder wrote into a locked slot file, or None when nobody holds it."""
    import fcntl
    try:
        fd = os.open(path, os.O_RDONLY)
    except OSError:
        return None
    try:
        try:
            fcntl.flock(fd, fcntl.LOCK_SH | fcntl.LOCK_NB)
        except BlockingIOError:
            try:
                meta = json.loads(os.pread(fd, 4096, 0) or b"{}")
            except ValueError:
                meta = {}  # a holder between truncate and write
            return meta if isinstance(meta, dict) else {}
        fcntl.flock(fd, fcntl.LOCK_UN)
        return None
    finally:
        os.close(fd)


def holders(home):
    found = []
    for path in sorted(home.glob("slot-*.lock")):
        meta = holder(path)
        if meta is not None:
            found.append(meta)
    return found


def checkout_id(cwd=None):
    """An opaque checkout identifier: no path, account or document name leaves this process."""
    import hashlib
    return hashlib.sha256(str(Path(cwd or Path.cwd()).resolve()).encode("utf-8")).hexdigest()[:12]


class Cancelled(Exception):
    pass


def acquire(label, home, env, wait, parent=None, say=lambda line: print(line, file=sys.stderr, flush=True)):
    """Take a free slot and size the grant. Returns (fd, slot, nonce, workers); the caller owns fd.
    With `parent`, a waiter whose parent goes away gives up rather than launch an orphan."""
    import fcntl
    slots = heavy_slots(env=env)
    deadline = time.monotonic() + wait
    next_status = 0.0
    while True:
        others = holders(home)
        if len(others) < slots:
            for index in range(slots):
                fd = os.open(slot_file(home, index), os.O_RDWR | os.O_CREAT, 0o600)
                try:
                    fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
                except BlockingIOError:
                    os.close(fd)
                    continue
                os.fchmod(fd, 0o600)
                nonce = uuid.uuid4().hex
                workers = grant_workers(env, slots, others, pressure_scale())
                meta = json.dumps({"label": label, "nonce": nonce, "workers": workers, "checkout": checkout_id(),
                                   "pid": os.getpid(), "since": int(time.time())}).encode("utf-8")
                os.ftruncate(fd, 0)
                if os.pwrite(fd, meta, 0) != len(meta):
                    os.close(fd)
                    raise OSError("short write to the heavy slot file")
                return fd, index, nonce, workers
        if parent is not None and os.getppid() != parent:
            raise Cancelled("the launcher that asked for this slot is gone; no process launched")
        now = time.monotonic()
        if now >= deadline:
            raise TimeoutError(f"{len(others)} heavy command(s) hold all {slots} slot(s) after {wait:.0f} s; no process launched")
        if now >= next_status:
            names = ", ".join(f"{h.get('label', '?')} (checkout {h.get('checkout', '?')})" for h in others)
            say(f"heavy slot: waiting for {names} (PE_HEAVY_SLOTS={slots}); up to {deadline - now:.0f} s more")
            next_status = now + 60
        time.sleep(min(0.5, max(0.0, deadline - now)))


def grant_problem(env):
    """None when the inherited grant is held by a live owner in its namespace; else why not."""
    grant, home = env.get(GRANT_ENV, ""), env.get(HOME_ENV, "")
    match = re.fullmatch(r"([0-9]{1,3}):([0-9a-f]{32})", grant)
    if not match or not home or not Path(home).is_absolute():
        return f"malformed {GRANT_ENV}/{HOME_ENV}"
    depth = decimal(env.get(DEPTH_ENV)) or 0
    if depth >= MAX_DEPTH:
        return f"{depth} nested heavy launches; a launcher is re-entering itself"
    meta = holder(slot_file(Path(home), int(match.group(1))))
    if meta is None:
        return "its slot is no longer held; the owner is gone"
    if meta.get("nonce") != match.group(2):
        return "its slot is held by another launch"
    return None


def grant_check():
    """Exit 0 when the inherited grant is live, else 3 with the reason on stderr."""
    problem = grant_problem(os.environ)
    if problem:
        print(f"HOLD: inherited heavy grant {os.environ.get(GRANT_ENV, '')!r} is invalid: {problem}. "
              f"Unset {GRANT_ENV} to launch fresh.", file=sys.stderr)
        return 3
    return 0


def stop_group(child, grace):
    """SIGTERM the workload's process group, wait up to `grace` for it to empty, then SIGKILL it."""
    for sig, budget in ((signal.SIGTERM, grace), (signal.SIGKILL, 5.0)):
        try:
            os.killpg(child.pid, sig)
        except ProcessLookupError:
            return
        until = time.monotonic() + budget
        while time.monotonic() < until:
            child.poll()  # reap the leader; a zombie still answers killpg
            try:
                os.killpg(child.pid, 0)
            except ProcessLookupError:
                return
            time.sleep(0.05)


def supervise(command, env, lock_fd, grace):
    """Run the workload in its own process group with the slot descriptor; one owner of teardown.
    Cancellation: SIGINT/SIGTERM/SIGHUP here, or this supervisor's parent going away (the launcher
    killed outright), stops the group with a bounded grace before the slot can free."""
    parent = os.getppid()
    cancelled = []
    previous = {sig: signal.signal(sig, lambda signum, _: cancelled.append(signum))
                for sig in (signal.SIGINT, signal.SIGTERM, signal.SIGHUP)}
    try:
        child = subprocess.Popen(command, env=env, start_new_session=True, pass_fds=(lock_fd,))
    except BaseException:
        for sig, handler in previous.items():
            signal.signal(sig, handler)
        raise
    try:
        while True:
            try:
                return child.wait(timeout=0.2)
            except subprocess.TimeoutExpired:
                pass
            if cancelled or os.getppid() != parent:
                signum = cancelled[0] if cancelled else signal.SIGHUP
                print(f"heavy launch: cancelled ({signal.Signals(signum).name}); stopping the workload", file=sys.stderr, flush=True)
                return 128 + signum
    finally:
        stop_group(child, grace)
        for sig, handler in previous.items():
            signal.signal(sig, handler)


def resolve_command(command):
    executable = shutil.which(command[0])
    if executable is None:
        raise FileNotFoundError(command[0])
    return [executable, *command[1:]]


def child_env(env, home, slot, nonce, workers, depth):
    return {**env, GRANT_ENV: f"{slot}:{nonce}", HOME_ENV: str(home), DEPTH_ENV: str(depth),
            "PE_LOCAL_MAX_WORKERS": str(workers)}


@contextmanager
def heavy_lease(label, wait=None):
    """Hold a heavy slot for in-process work (workstation.py setup) and give children its grant.
    Windows: no lease, unchanged. An inherited live grant is reused; an invalid one raises."""
    if os.name == "nt" or os.environ.get("CI"):
        yield
        return
    if GRANT_ENV in os.environ:
        problem = grant_problem(os.environ)
        if problem:
            raise ValueError(f"inherited heavy grant is invalid: {problem}")
        yield
        return
    home = heavy_home(os.environ)
    fd, slot, nonce, workers = acquire(label, home, os.environ, DEFAULT_HEAVY_WAIT if wait is None else wait)
    saved = {k: os.environ.get(k) for k in (GRANT_ENV, HOME_ENV, DEPTH_ENV, "PE_LOCAL_MAX_WORKERS")}
    os.environ.update(child_env(os.environ, home, slot, nonce, workers, 1))
    try:
        yield
    finally:
        for key, value in saved.items():
            if value is None:
                os.environ.pop(key, None)
            else:
                os.environ[key] = value
        os.close(fd)


def launch(argv):
    """reservation.py launch <label> [--wait S] [--grace S] -- <command...>: the heavy supervisor."""
    parser = argparse.ArgumentParser(prog="reservation.py launch")
    parser.add_argument("label", choices=LAUNCH_LABELS)
    parser.add_argument("--wait", type=float, default=None, help="slot deadline in seconds (PE_HEAVY_WAIT, default 3600)")
    parser.add_argument("--grace", type=float, default=10.0, help="seconds a stopped workload gets before SIGKILL")
    split = argv.index("--") if "--" in argv else len(argv)
    options = parser.parse_args(argv[:split])
    command = argv[split + 1:]
    if not command:
        parser.error("needs -- <command...>")
    command = resolve_command(command)
    env = dict(os.environ)
    if os.name == "nt":  # Windows launches stay direct; explicit `run <kind>` keeps the job-object path.
        return subprocess.call(command, env=env)
    if GRANT_ENV in env:
        problem = grant_problem(env)
        if problem:
            print(f"HOLD: inherited heavy grant is invalid: {problem}. Unset {GRANT_ENV} to launch fresh.", file=sys.stderr)
            return 3
        env[DEPTH_ENV] = str((decimal(env.get(DEPTH_ENV)) or 0) + 1)
        os.execve(command[0], command, env)  # the outer supervisor owns the slot and teardown
    wait = options.wait if options.wait is not None else float(decimal(env.get("PE_HEAVY_WAIT")) or DEFAULT_HEAVY_WAIT)
    home = heavy_home(env)
    fd, slot, nonce, workers = acquire(options.label, home, env, wait, parent=os.getppid())
    try:
        return supervise(command, child_env(env, home, slot, nonce, workers, 1), fd, options.grace)
    finally:
        os.close(fd)


if __name__ == "__main__":
    try:
        verb = sys.argv[1] if len(sys.argv) > 1 else ""
        sys.exit(launch(sys.argv[2:]) if verb == "launch" else grant_check() if verb == "grant-check" else run(sys.argv[1:]))
    except KeyboardInterrupt:
        print("HOLD: interrupted; no process launched", file=sys.stderr)
        sys.exit(130)
    except Cancelled as error:
        print(f"HOLD: {error}", file=sys.stderr)
        sys.exit(129)
    except (OSError, ValueError, TimeoutError, sqlite3.Error) as error:
        print(f"HOLD: {error}", file=sys.stderr)
        sys.exit(3)
