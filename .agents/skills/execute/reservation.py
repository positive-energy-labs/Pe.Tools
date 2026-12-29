"""Heavy-command admission. One user/machine namespace across all checkouts.

Two lanes, suite and build, run one command each. A suite may use the whole machine. A build gets a quarter
of the cores, which everything it starts inherits, so it cannot starve the suite beside it. Windows builds for Revit
and runs no gate, so there two builds run at once and share half the cores.
A command takes one lane, so it never holds one while it waits for the other. Keep it so: a holder that waits
blocks everyone behind it.
`run` wraps a command. `take_lane` and `hold` give the lane to a process that is already running, until
it exits; the repo's own scripts use those (`ts/scripts/lane.ts`, `tools/workstation.py`).

POSIX: a kind memory floor, one flock per lane, and `run` stops the process group on exit.
Windows, below:

`run` joins a kill-on-close Job BEFORE spawning. Never use this for SDK
sessions or persistent services: their lifecycle authority is elsewhere.
The launched command's exit releases admission; leftover helpers are reported
and stopped by job closure when the coordinator exits.
Only migrated launchers participate. Envelopes are admission estimates, not OS
memory limits; unmanaged work or a job exceeding its envelope can exhaust RAM.
"""
import argparse
from contextlib import contextmanager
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
import threading
import time
import uuid

GIB = 2**30
# Existing floors minus the four-GiB stop headroom. These are envelopes, not caps.
BUDGETS = {"codegen": 4, "build": 4, "suite": 4, "browser": 4}
LANES = {"codegen": "build", "build": "build", "suite": "suite", "browser": "suite"}
AT_ONCE = {"suite": 1, "build": 2 if os.name == "nt" else 1}
ADMIT_ONLY = ("revit-test", "revit-drive")
HEADROOM = 4 * GIB
LIGHT_WORKERS = "2"
UNLIMITED = 2**31
REMIND_S = 300
CHECKOUT = Path(__file__).resolve().parents[3]
_held = []  # the lane's lock lives as long as this process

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
    set_affinity = api(K, "SetProcessAffinityMask", [w.HANDLE, c.c_size_t])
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


def core_threads():
    """This process's CPUs, grouped by physical core."""
    if os.name == "nt":
        count = os.cpu_count() or 1
        return [range(n, min(n + 2, count)) for n in range(0, count, 2)] if count <= 64 else []
    if not hasattr(os, "sched_setaffinity"):
        return []
    cores = {}
    for cpu in sorted(os.sched_getaffinity(0)):
        try:
            core = Path(f"/sys/devices/system/cpu/cpu{cpu}/topology/thread_siblings_list").read_text()
        except OSError:
            core = cpu
        cores.setdefault(core, []).append(cpu)
    return list(cores.values())


def build_cpus(cores=None, at_once=AT_ONCE["build"]):
    """The last cores, a quarter for each build that runs at once; empty, meaning no limit, with fewer than four."""
    cores = core_threads() if cores is None else cores
    return [cpu for core in cores[len(cores) - len(cores) // 4 * at_once:] for cpu in core]


def pin(pid, cpus):
    if os.name == "nt":
        handle = checked(open_process(0x1200, False, pid))
        try:
            checked(set_affinity(handle, sum(1 << cpu for cpu in cpus)))
        finally:
            close(handle)
        return
    # FOOTGUN: Linux affinity is per thread, so a running Node process needs every one of its threads set.
    for thread in os.listdir(f"/proc/{pid}/task"):
        try:
            os.sched_setaffinity(int(thread), cpus)
        except ProcessLookupError:
            pass


def alive(pid):
    if os.name == "nt":
        return identity(pid) is not None
    try:
        os.kill(pid, 0)
    except ProcessLookupError:
        return False
    except PermissionError:
        pass
    return True


def lane_home(home=None):
    chosen = home or os.environ.get("PE_MACHINE_RESERVATION_HOME")
    if chosen:
        return Path(chosen).resolve()
    if os.name == "nt":
        return Path(os.environ["LOCALAPPDATA"]) / "Positive Energy/Pe.Tools/machine-reservations-v1"
    return Path.home() / ".local/state/pe-tools"


class Queue:
    """What a waiting command tells its reader: at the start, when the holder changes, and every few minutes."""

    def __init__(self, home, lane):
        self.file, self.lane = home / f"{lane}.json", lane
        self.started, self.said, self.last = time.monotonic(), None, 0

    def holder(self):
        try:
            h = json.loads(self.file.read_text(encoding="utf-8"))
            if alive(h["pid"]):
                return (f"held by: {h['command']}\n  in {h['checkout']}, thread {h['thread'] or 'none'}, pid {h['pid']}, "
                        f"since {time.strftime('%H:%M:%S', time.localtime(h['since']))}")
        except (OSError, ValueError, KeyError):
            pass
        return "held by a command that has not recorded its name: it runs from an older checkout or has only just started"

    def say(self, why=None):
        why = why or self.holder()
        now = time.monotonic()
        if why == self.said and now - self.last < REMIND_S:
            return
        self.said, self.last = why, now
        print(f"Waiting {now - self.started:.0f}s for this machine's {self.lane} lane, which runs {['one command', 'two commands'][AT_ONCE[self.lane] - 1]} at a time "
              f"across all checkouts.\n  {why}\n  Nothing has started yet. It starts by itself when its turn comes; "
              "stopping it only gives up its place.", file=sys.stderr, flush=True)

    def admitted(self, pid, command):
        if self.said:
            print(f"Got the {self.lane} lane after {time.monotonic() - self.started:.0f}s.", file=sys.stderr, flush=True)
        partial = self.file.with_suffix(f".{os.getpid()}")
        partial.write_text(json.dumps({"pid": pid, "checkout": str(CHECKOUT), "thread": os.environ.get("T3CODE_THREAD_ID", ""),
                                       "command": " ".join(command)[:300], "since": time.time()}), encoding="utf-8")
        os.replace(partial, self.file)


def flock_lane(home, lane, deadline, queue):
    import fcntl
    home.mkdir(parents=True, exist_ok=True)
    handle = open(home / f"{lane}.lock", "a")
    try:
        fcntl.flock(handle, fcntl.LOCK_EX | fcntl.LOCK_NB)
        return handle
    except BlockingIOError:
        pass
    # A blocking flock keeps the kernel's queue order; polling would let a newcomer in first.
    waiter = threading.Thread(target=fcntl.flock, args=(handle, fcntl.LOCK_EX), daemon=True)
    waiter.start()
    while waiter.is_alive():
        if time.monotonic() >= deadline:
            raise TimeoutError(f"queue deadline expired; no process launched; {queue.holder()}")
        queue.say()
        waiter.join(min(1, max(0, deadline - time.monotonic())))
    return handle


def new_row(kind, deadline):
    row = {"id": uuid.uuid4().hex, "pid": os.getpid(), "created": identity(os.getpid()),
           "checkout": str(Path.cwd().resolve()), "thread": os.environ.get("T3CODE_THREAD_ID", ""),
           # An older checkout refuses the whole table over a kind it does not know.
           "kind": "codegen" if kind == "build" else kind,
           "budget": int(BUDGETS[kind] * GIB), "running": False, "deadline": deadline}
    row["job"] = "Local\\Pe.Tools.reservation." + row["id"]
    return row


def windows_lane(home, row, deadline, queue):
    while True:
        with state(home, max(min(deadline, time.monotonic() + 60), time.monotonic() + 0.1)) as rows:
            sweep(rows)
            if not any(r["id"] == row["id"] for r in rows):
                rows.append(row)
            running = [LANES[r["kind"]] for r in rows if r["running"]]
            busy = {lane for lane, most in AT_ONCE.items() if running.count(lane) >= most}
            first = next((r for r in rows if not r["running"] and LANES[r["kind"]] not in busy), None)
            free, commit = capacity()
            if first and first["id"] == row["id"] and fits(free, commit, rows, row["budget"]):
                next(r for r in rows if r["id"] == row["id"])["running"] = True
                row["running"] = True
                return
        if time.monotonic() >= deadline:
            raise TimeoutError("queue deadline expired; no process launched")
        queue.say(None if LANES[row["kind"]] in busy else f"the lane is free, memory is not: {free / GIB:.1f} GiB available")
        time.sleep(min(0.1, max(0, deadline - time.monotonic())))


def acquire(kind, home, deadline, pid, command, row=None):
    """Wait for the kind's lane and memory, then record the holder and limit `pid` if it builds."""
    lane = LANES[kind]
    queue = Queue(home, lane)
    if os.name == "nt":
        row = row or new_row(kind, deadline)
        windows_lane(home, row, deadline, queue)
    else:
        _held.append(flock_lane(home, lane, deadline, queue))
        floor = HEADROOM + BUDGETS[kind] * GIB
        while (free := capacity()[0]) < floor:
            why = f"free memory {free / GIB:.1f} GiB under the {kind} floor {floor / GIB:.1f} GiB"
            if time.monotonic() >= deadline:
                raise TimeoutError(why)
            queue.say(why)
            time.sleep(min(0.25, max(0, deadline - time.monotonic())))
    queue.admitted(pid, command)
    lane_env = {"PE_MACHINE_LANE": lane, "PE_MACHINE_RESERVATION_HOME": str(home),
                # .NET's shared compiler and build nodes outlive a build and keep their first starter's CPUs.
                "UseSharedCompilation": "false", "MSBUILDDISABLENODEREUSE": "1"}
    if lane == "build" and (cpus := build_cpus()):
        # `gate` plans its stages for the whole machine and shares these CPUs. Planned for these CPUs, its lint and
        # its guards would each run alone.
        lane_env["PE_STAGE_CPUS"] = os.environ.get("PE_STAGE_CPUS") or str(sum(map(len, core_threads())))
        pin(pid, cpus)
    os.environ.update(lane_env)
    return lane_env


def unqueued():
    """Inside a lane already, or on a CI runner that belongs to one job."""
    return bool(os.environ.get("PE_MACHINE_LANE") or os.environ.get("GITHUB_ACTIONS"))


def take_lane(kind, command):
    """Hold the lane in this process until it exits. Children inherit it."""
    if not unqueued():
        acquire(kind, lane_home(), time.monotonic() + UNLIMITED, os.getpid(), command)


def hold(kind, pid, command):
    """Hold the lane for a running process: its environment on stdout once it has it, then until stdin closes."""
    threading.Thread(target=lambda: (sys.stdin.buffer.read(), os._exit(0)), daemon=True).start()
    print(json.dumps(acquire(kind, lane_home(), time.monotonic() + UNLIMITED, pid, command)), flush=True)
    threading.Event().wait()


def run(argv):
    parser = argparse.ArgumentParser(description=__doc__, epilog="admit-only: " + ", ".join(ADMIT_ONLY)
                                     + "; pe-revit session owns SDK lifetimes, outside this kill-on-close job")
    parser.add_argument("kind", choices=["light", *BUDGETS, *ADMIT_ONLY])
    parser.add_argument("--wait", type=float, default=UNLIMITED, help="give up after this many seconds in the queue; default: wait")
    parser.add_argument("--owns-suite", action="store_true")
    parser.add_argument("--home", type=Path)
    parser.add_argument("--receipt", type=Path)
    split = argv.index("--") if "--" in argv else len(argv)
    options = parser.parse_args(argv[:split])
    if options.kind in ADMIT_ONLY:
        print(f"REFUSE {options.kind}: admit-only; pe-revit session owns SDK lifetimes, outside this kill-on-close job", file=sys.stderr)
        return 4
    command = argv[split + 1:]
    if not command or not 0 <= options.wait <= UNLIMITED:
        parser.error("needs -- command and a wait of 0 seconds or more")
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
        return subprocess.call(command, env={"PE_LOCAL_MAX_WORKERS": LIGHT_WORKERS, **os.environ})
    if os.name != "nt":
        return subprocess.call(command) if unqueued() else run_posix(options, command)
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
            if row is None or identity(row["pid"]) != row["created"]:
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
        return subprocess.call(command)
    if unqueued():
        return subprocess.call(command)
    options.home = lane_home(options.home)
    started = time.monotonic()
    deadline = started + options.wait
    row = new_row(options.kind, deadline)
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
        try:
            acquire(options.kind, options.home, deadline, os.getpid(), command, row)
        except TimeoutError as error:
            print(f"HOLD: {error}", file=sys.stderr)
            return 3
        admitted = time.monotonic()
        child = subprocess.Popen(command, env={**os.environ, "PE_MACHINE_RESERVATION_JOB": row["job"]})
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


def run_posix(options, command):
    """Run one command in its lane and stop its process group when it exits or this process is stopped."""
    signal.signal(signal.SIGTERM, lambda *_: sys.exit(143))
    acquire(options.kind, lane_home(options.home), time.monotonic() + options.wait, os.getpid(), command)
    child = subprocess.Popen(command, start_new_session=True)
    try:
        return child.wait()
    finally:
        try:
            os.killpg(child.pid, signal.SIGTERM)
        except ProcessLookupError:
            pass


if __name__ == "__main__":
    try:
        if sys.argv[1:2] == ["hold"]:
            sys.exit(hold(sys.argv[2], int(sys.argv[3]), sys.argv[4:]))
        sys.exit(run(sys.argv[1:]))
    except (OSError, ValueError, TimeoutError, sqlite3.Error) as error:
        print(f"HOLD: {error}", file=sys.stderr)
        sys.exit(3)
