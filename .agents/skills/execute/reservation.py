"""Heavy-command admission. One user/machine namespace across all checkouts.

POSIX: a kind memory floor, host-wide heavy-suite slots (flock, PE_HEAVY_SLOTS), live worker
sizing from CPU pressure, and the process group stopped on exit.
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
import datetime as dt
import json
import math
import os
from pathlib import Path
import re
import shutil
import signal
import sqlite3
import subprocess
import sys
import time
import uuid

GIB = 2**30
# Existing floors minus the four-GiB stop headroom. These are envelopes, not caps.
BUDGETS = {"codegen": 4, "suite": 4, "browser": 4}
SLOT_KINDS = ("suite", "codegen", "verify", "guards", "tlc")
HEAVY_KINDS = frozenset(SLOT_KINDS)
ADMIT_ONLY = ("revit-test", "revit-drive")
HEADROOM = 4 * GIB
DEFAULT_WORKERS = 4  # only when the host's CPUs or memory cannot be read
DEFAULT_SLOT_WAIT = 600.0
MAX_WAIT = 3600.0
SUITE_LOCK = Path.home() / ".local" / "state" / "pe-tools" / "suite.lock"
_UNSET = object()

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


def worker_cap(cpus=None, mem_gib=None, env=None):
    """Static worker ceiling: PE_LOCAL_MAX_WORKERS wins (0 = uncapped), else
    half the CPUs bounded by one worker per 4 GiB, never under 2 (2026-12-03: 23 workers pinned a desk CPU)."""
    raw = (os.environ if env is None else env).get("PE_LOCAL_MAX_WORKERS", "").strip()
    if raw.isdigit():
        return int(raw)
    cpus = host_cpus() if cpus is None else cpus
    mem_gib = host_mem_gib() if mem_gib is None else mem_gib
    if not cpus or not mem_gib:
        return DEFAULT_WORKERS
    return max(2, min(cpus // 2, int(mem_gib // 4)))


def heavy_slots(cpus=None, env=None):
    """Host-wide concurrent heavy-suite slots: PE_HEAVY_SLOTS if positive integer, else max(1, cpus // 8)."""
    raw = (os.environ if env is None else env).get("PE_HEAVY_SLOTS", "").strip()
    if raw.isdigit() and int(raw) >= 1:
        return int(raw)
    cpus = host_cpus() if cpus is None else cpus
    return max(1, (cpus or 8) // 8)


def read_linux_cpu_psi(path=Path("/proc/pressure/cpu")):
    """Return (some avg10, some avg60) percentages from Linux PSI, or None if unavailable."""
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


def read_loadavg():
    """Return POSIX (1m, 5m, 15m) load averages, or None on platforms without getloadavg."""
    if not hasattr(os, "getloadavg"):
        return None
    try:
        return os.getloadavg()
    except OSError:
        return None


def pressure_scale(platform=None, cpus=None, psi=_UNSET, loadavg=_UNSET):
    """Return (scale_factor in [0.25, 1.0], psi_cpu_avg10 or None). Deterministic and zero-sleep."""
    plat = sys.platform if platform is None else platform
    if plat == "win32":
        return 1.0, None
    if plat.startswith("linux"):
        reading = read_linux_cpu_psi() if psi is _UNSET else psi
        if reading is not None:
            avg10, avg60 = reading
            pressure = max(avg10, avg60)
            if pressure <= 10.0:
                factor = 1.0
            elif pressure >= 40.0:
                factor = 0.25
            else:
                factor = 1.0 - 0.75 * (pressure - 10.0) / 30.0
            return factor, round(avg10, 2)
    loads = read_loadavg() if loadavg is _UNSET else loadavg
    eff_cpus = host_cpus() if cpus is None else cpus
    if loads is not None and eff_cpus:
        ratio = max(loads[0], loads[1]) / eff_cpus
        if ratio <= 0.5:
            factor = 1.0
        elif ratio >= 1.5:
            factor = 0.25
        else:
            factor = 1.0 - 0.75 * (ratio - 0.5)
        return factor, None
    return 1.0, None


def slot_home(home=None, env=None):
    if home is not None:
        return Path(home)
    configured = (os.environ if env is None else env).get("PE_RESERVATION_HOME", "").strip()
    return Path(configured) if configured else SUITE_LOCK.parent


def slot_path(home, index):
    return Path(home) / ("suite.lock" if index == 0 else f"suite-{index}.lock")


def _read_slot_holder(path):
    """Return holder metadata dict if `path` is flock-held by a live process, else None."""
    if os.name == "nt":
        return None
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
                raw = os.read(fd, 8192).decode("utf-8", errors="replace").strip()
                data = json.loads(raw) if raw else {}
                return data if isinstance(data, dict) else {}
            except (OSError, ValueError):
                return {}
        else:
            fcntl.flock(fd, fcntl.LOCK_UN)
            return None
    finally:
        os.close(fd)


def held_slots(home=None, env=None, *, skip_index=None):
    """Return [(slot_index, holder_meta), ...] for currently held POSIX heavy slots."""
    if os.name == "nt":
        return []
    root = slot_home(home, env=env)
    if not root.is_dir():
        return []
    total = heavy_slots(env=env)
    indices = list(range(total))
    for path in sorted(root.glob("suite-*.lock")):
        m = re.fullmatch(r"suite-(\d+)\.lock", path.name)
        if m:
            idx = int(m.group(1))
            if idx not in indices:
                indices.append(idx)
    held = []
    for idx in indices:
        if idx == skip_index:
            continue
        meta = _read_slot_holder(slot_path(root, idx))
        if meta is not None:
            held.append((idx, meta))
    return held


def granted_workers(
    cpus=None,
    mem_gib=None,
    env=None,
    *,
    platform=None,
    psi=_UNSET,
    loadavg=_UNSET,
    active_heavy=None,
    holds_slot=False,
    home=None,
):
    """Live-sized worker count bounded by worker_cap(). PE_LOCAL_MAX_WORKERS always wins (0 = uncapped).
    Linux scales by CPU PSI and active heavy suites; macOS falls back to loadavg; Windows is unchanged."""
    environ = os.environ if env is None else env
    raw = environ.get("PE_LOCAL_MAX_WORKERS", "").strip()
    if raw.isdigit():
        return int(raw)
    ceiling = worker_cap(cpus=cpus, mem_gib=mem_gib, env=environ)
    plat = sys.platform if platform is None else platform
    if plat == "win32":
        return ceiling
    eff_cpus = host_cpus() if cpus is None else cpus
    active = len(held_slots(home=home, env=environ)) if active_heavy is None else active_heavy
    concurrent = max(1, active if holds_slot else active + 1)
    factor, _ = pressure_scale(platform=plat, cpus=eff_cpus, psi=psi, loadavg=loadavg)
    return max(1, min(ceiling, int(math.floor((ceiling / concurrent) * factor))))


def grant_reading(
    home=None,
    env=None,
    *,
    holds_slot=False,
    platform=None,
    cpus=None,
    mem_gib=None,
    psi=_UNSET,
    loadavg=_UNSET,
    active_heavy=None,
):
    """Single-read live sizing snapshot for `reservation.py grant --json`."""
    environ = os.environ if env is None else env
    plat = sys.platform if platform is None else platform
    eff_cpus = host_cpus() if cpus is None else cpus
    raw = environ.get("PE_LOCAL_MAX_WORKERS", "").strip()
    override = raw.isdigit()
    ceiling = worker_cap(cpus=eff_cpus, mem_gib=mem_gib, env={})
    active = len(held_slots(home=home, env=environ)) if active_heavy is None else active_heavy
    factor, psi_avg10 = pressure_scale(platform=plat, cpus=eff_cpus, psi=psi, loadavg=loadavg)
    if override:
        workers = int(raw)
    elif plat == "win32":
        workers = ceiling
    else:
        concurrent = max(1, active if holds_slot else active + 1)
        workers = max(1, min(ceiling, int(math.floor((ceiling / concurrent) * factor))))
    return {
        "workers": workers,
        "ceiling": ceiling,
        "slots_total": heavy_slots(cpus=eff_cpus, env=environ),
        "slots_held": active,
        "psi_cpu_avg10": psi_avg10,
        "override": override,
    }


def cap_local_workers(command, env, *, workers=None, home=None, holds_slot=False):
    """Export the worker cap every Vite config reads, and pass it to a direct Vitest call."""
    env = dict(env)
    cap = granted_workers(env=env, home=home, holds_slot=holds_slot) if workers is None else workers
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


def _utc_now():
    return dt.datetime.now(dt.timezone.utc).isoformat(timespec="milliseconds").replace("+00:00", "Z")


def _git_sha(cwd):
    try:
        res = subprocess.run(
            ["git", "rev-parse", "HEAD"],
            cwd=cwd,
            capture_output=True,
            text=True,
            timeout=3,
        )
        return res.stdout.strip() if res.returncode == 0 else ""
    except (OSError, subprocess.SubprocessError):
        return ""


def _checkout_label(cwd):
    path = Path(cwd).resolve()
    for candidate in (path, *path.parents):
        if (candidate / ".git").exists():
            return candidate.name
    return path.name or str(path)


def _format_holder(index, meta):
    kind = meta.get("kind")
    pid = meta.get("pid")
    checkout = meta.get("checkout")
    if kind and pid:
        return f"{kind} pid {pid} ({checkout})" if checkout else f"{kind} pid {pid}"
    if pid:
        return f"pid {pid}"
    return f"slot {index}"


def _pid_alive(pid):
    if type(pid) is not int or pid <= 0:
        return False
    if os.name == "nt":
        try:
            return identity(pid) is not None
        except OSError:
            return False
    try:
        os.kill(pid, 0)
        return True
    except PermissionError:
        return True
    except ProcessLookupError:
        return False


def make_heavy_grant(*, kind, slot, home, workers, pid=None):
    return json.dumps(
        {
            "id": uuid.uuid4().hex,
            "pid": os.getpid() if pid is None else pid,
            "kind": kind,
            "slot": slot,
            "home": str(Path(home).resolve()),
            "workers": workers,
        },
        separators=(",", ":"),
    )


def inherited_heavy_grant(home, env=None):
    """Return parsed PE_HEAVY_GRANT when its owner PID is alive and namespace matches `home`."""
    raw = (os.environ if env is None else env).get("PE_HEAVY_GRANT", "").strip()
    if not raw:
        return None
    try:
        data = json.loads(raw)
    except ValueError:
        return None
    if not isinstance(data, dict):
        return None
    pid = data.get("pid")
    grant_home = data.get("home")
    workers = data.get("workers")
    if not _pid_alive(pid) or not isinstance(grant_home, str) or not Path(grant_home).is_absolute():
        return None
    if type(workers) is not int or workers < 0:
        return None
    if home is not None and Path(grant_home).resolve() != Path(home).resolve():
        return None
    return data


def write_check_receipt(
    *,
    kind,
    argv,
    exit_code,
    start_utc,
    end_utc,
    wall_s,
    wait_s,
    workers_granted,
    psi_cpu_avg10_at_start,
    cwd=None,
    git_sha=None,
    env=None,
):
    """Append one atomic JSON line to PE_CHECK_RECEIPT_LOG when set; no-op otherwise."""
    environ = os.environ if env is None else env
    log_path = environ.get("PE_CHECK_RECEIPT_LOG", "").strip()
    if not log_path:
        return
    cwd_str = str(Path.cwd() if cwd is None else cwd)
    sha = _git_sha(cwd_str) if git_sha is None else git_sha
    record = {
        "start_utc": start_utc,
        "end_utc": end_utc,
        "wall_s": round(max(0.0, float(wall_s)), 3),
        "wait_s": round(max(0.0, float(wait_s)), 3),
        "kind": kind,
        "argv": [str(a)[:256] for a in list(argv)[:6]],
        "exit": int(exit_code),
        "workers_granted": int(workers_granted),
        "psi_cpu_avg10_at_start": psi_cpu_avg10_at_start,
        "cwd": cwd_str,
        "git_sha": sha,
        "host_role": environ.get("PE_HOST_ROLE", ""),
    }
    thread_id = environ.get("T3CODE_THREAD_ID", "").strip()
    if thread_id:
        record["T3CODE_THREAD_ID"] = thread_id
    payload = (json.dumps(record, separators=(",", ":")) + "\n").encode("utf-8")
    target = Path(log_path)
    try:
        target.parent.mkdir(parents=True, exist_ok=True)
        flags = os.O_WRONLY | os.O_CREAT | os.O_APPEND
        if hasattr(os, "O_BINARY"):
            flags |= os.O_BINARY
        fd = os.open(target, flags, 0o644)
        try:
            os.write(fd, payload)
        finally:
            os.close(fd)
    except OSError as error:
        print(f"receipt log write failed ({target}): {error}", file=sys.stderr)


def _default_slot_wait(env=None):
    raw = (os.environ if env is None else env).get("PE_HEAVY_WAIT", "").strip()
    if raw:
        try:
            value = float(raw)
            if 0 <= value <= MAX_WAIT:
                return value
        except ValueError:
            pass
    return DEFAULT_SLOT_WAIT


def _resolve_command(command):
    cmd = list(command)
    # Strip Windows .exe suffix on POSIX so cross-OS scripts (e.g. ts/package.json codegen) work unmodified.
    if os.name != "nt" and cmd[0].lower().endswith(".exe") and Path(cmd[0]).name == cmd[0]:
        cmd[0] = cmd[0][:-4]
    # Executable argv only: list2cmdline cannot escape cmd.exe shell syntax.
    executable = shutil.which(cmd[0])
    if executable is None:
        raise FileNotFoundError(cmd[0])
    cmd[0] = executable
    # TODO: T-MACH: this refuses `npx <tool>`, the form a writer reaches for first (npx is a .cmd on Windows).
    # The words name pnpm only. Name the direct form for a package bin too (node node_modules/<pkg>/bin/<tool>).
    if executable.lower().endswith((".cmd", ".bat")):
        raise ValueError("batch forwarding is unsupported; invoke an executable or node <pnpm.cjs> directly")
    return cmd


def run(argv):
    parser = argparse.ArgumentParser(description=__doc__, epilog="admit-only: " + ", ".join(ADMIT_ONLY)
                                     + "; pe-revit session owns SDK lifetimes, outside this kill-on-close job")
    parser.add_argument("kind", choices=["light", *BUDGETS, *ADMIT_ONLY])
    parser.add_argument("--wait", type=float, default=60, help=f"queue deadline in seconds, 0..{int(MAX_WAIT)}")
    parser.add_argument("--owns-suite", action="store_true")
    parser.add_argument("--home", type=Path)
    parser.add_argument("--receipt", type=Path)
    split = argv.index("--") if "--" in argv else len(argv)
    options = parser.parse_args(argv[:split])
    if options.kind in ADMIT_ONLY:
        print(f"REFUSE {options.kind}: admit-only; pe-revit session owns SDK lifetimes, outside this kill-on-close job", file=sys.stderr)
        return 4
    raw_command = argv[split + 1:]
    if not raw_command or not 0 <= options.wait <= MAX_WAIT:
        parser.error(f"needs -- command and a wait between 0 and {int(MAX_WAIT)} seconds")
    if options.kind == "suite" and not options.owns_suite and os.environ.get("T3CODE_THREAD_ID", "").startswith("thread:delegated-task:"):
        print("REFUSE suite: a delegated child runs a full suite only when its brief names it the owner, and then passes --owns-suite", file=sys.stderr)
        return 4
    command = _resolve_command(raw_command)
    if options.kind == "light":
        capped, capped_env = cap_local_workers(command, os.environ, home=options.home, holds_slot=False)
        return subprocess.call(capped, env=capped_env)
    if os.name != "nt":
        return run_posix(options, command, raw_argv=raw_command)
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
    admitted_utc = None
    workers_granted = worker_cap(env=os.environ)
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
                    admitted_utc = _utc_now()
            if admitted is not None:
                break
            if time.monotonic() >= deadline:
                print("HOLD: queue deadline expired; no process launched", file=sys.stderr)
                return 3
            time.sleep(min(0.1, max(0, deadline - time.monotonic())))
        grant_str = make_heavy_grant(kind=options.kind, slot=0, home=options.home, workers=workers_granted)
        capped, capped_env = cap_local_workers(
            command,
            {**os.environ, "PE_MACHINE_RESERVATION_JOB": row["job"],
             "PE_MACHINE_RESERVATION_HOME": str(options.home),
             "PE_HEAVY_GRANT": grant_str},
            workers=workers_granted,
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
        if admitted is not None:
            write_check_receipt(
                kind=options.kind,
                argv=raw_command,
                exit_code=result,
                start_utc=admitted_utc or _utc_now(),
                end_utc=_utc_now(),
                wall_s=finished - admitted,
                wait_s=admitted - started,
                workers_granted=workers_granted,
                psi_cpu_avg10_at_start=None,
            )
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
    """Acquire one POSIX flock file; the OS drops the lock when its holder dies."""
    import fcntl
    path = Path(path)
    path.parent.mkdir(parents=True, exist_ok=True)
    fd = os.open(path, os.O_CREAT | os.O_RDWR, 0o644)
    try:
        while True:
            try:
                fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
                break
            except BlockingIOError:
                if time.monotonic() >= deadline:
                    raise TimeoutError(f"another suite holds {path}; no process launched") from None
                time.sleep(0.25)
        try:
            yield fd
        finally:
            fcntl.flock(fd, fcntl.LOCK_UN)
    finally:
        os.close(fd)


@contextmanager
def heavy_slot_lock(home, deadline, *, kind="suite", argv=(), env=None):
    """Acquire one of PE_HEAVY_SLOTS host-wide POSIX flocks. Queues visibly; raises TimeoutError on deadline."""
    import fcntl
    root = slot_home(home, env=env)
    root.mkdir(parents=True, exist_ok=True)
    total = heavy_slots(env=env)
    wait_started = time.monotonic()
    announced = False
    cwd = str(Path.cwd())
    meta = {
        "pid": os.getpid(),
        "kind": kind,
        "cwd": cwd,
        "checkout": _checkout_label(cwd),
        "argv": [str(a)[:128] for a in list(argv)[:6]],
        "thread": (os.environ if env is None else env).get("T3CODE_THREAD_ID", ""),
        "started_utc": _utc_now(),
    }
    payload = json.dumps(meta, separators=(",", ":")).encode("utf-8")
    while True:
        for idx in range(total):
            path = slot_path(root, idx)
            fd = os.open(path, os.O_CREAT | os.O_RDWR, 0o644)
            try:
                fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
            except BlockingIOError:
                os.close(fd)
                continue
            except BaseException:
                os.close(fd)
                raise
            try:
                os.ftruncate(fd, 0)
                os.lseek(fd, 0, os.SEEK_SET)
                os.write(fd, payload)
                wait_s = time.monotonic() - wait_started
                active = 1 + len(held_slots(home=root, env=env, skip_index=idx))
                yield idx, wait_s, active
            finally:
                try:
                    os.ftruncate(fd, 0)
                except OSError:
                    pass
                try:
                    fcntl.flock(fd, fcntl.LOCK_UN)
                finally:
                    os.close(fd)
            return
        holders = held_slots(home=root, env=env)
        held_count = len(holders)
        if held_count < total and time.monotonic() < deadline:
            time.sleep(0.02)
            continue
        shown = max(held_count, total)
        summary = ", ".join(_format_holder(i, m) for i, m in holders) or f"{shown} holder(s)"
        if time.monotonic() >= deadline:
            raise TimeoutError(f"heavy slots full ({shown}/{total} held by {summary}); no process launched") from None
        if not announced:
            print(f"waiting for heavy slot ({shown}/{total} held by {summary})", file=sys.stderr, flush=True)
            announced = True
        time.sleep(min(0.25, max(0.01, deadline - time.monotonic())))


def _wait_posix_floor(kind, floor, deadline):
    while True:
        free, _ = capacity()
        if free >= floor:
            return True
        if time.monotonic() >= deadline:
            print(f"HOLD: free memory {free / GIB:.1f} GiB under the {kind} floor {floor / GIB:.1f} GiB", file=sys.stderr)
            return False
        time.sleep(min(0.25, max(0, deadline - time.monotonic())))


def run_posix(options, command, *, raw_argv=None):
    """POSIX heavy-command runner: host-wide heavy slots, memory floor, live worker sizing, receipts, pg cleanup."""
    home = slot_home(options.home)
    argv_label = list(command if raw_argv is None else raw_argv)
    if options.kind in HEAVY_KINDS:
        grant = inherited_heavy_grant(home, os.environ)
        if grant is not None:
            env = dict(os.environ)
            workers = None if env.get("PE_LOCAL_MAX_WORKERS", "").strip().isdigit() else grant["workers"]
            capped, capped_env = cap_local_workers(command, env, workers=workers, home=home, holds_slot=True)
            child = subprocess.Popen(capped, env=capped_env, start_new_session=True)
            try:
                return child.wait()
            finally:
                try:
                    os.killpg(child.pid, signal.SIGTERM)
                except ProcessLookupError:
                    pass
    wait_started = time.monotonic()
    deadline = wait_started + options.wait
    floor = HEADROOM + BUDGETS.get(options.kind, 4) * GIB
    takes_slot = options.kind in HEAVY_KINDS
    lock = heavy_slot_lock(home, deadline, kind=options.kind, argv=argv_label) if takes_slot else nullcontext((None, 0.0, None))
    with lock as (slot_idx, _slot_wait, active_count):
        if not _wait_posix_floor(options.kind, floor, deadline):
            return 3
        start_mono = time.monotonic()
        start_utc = _utc_now()
        wait_s = start_mono - wait_started
        psi = read_linux_cpu_psi() if sys.platform.startswith("linux") else None
        psi_avg10 = round(psi[0], 2) if psi is not None else None
        workers = granted_workers(
            env=os.environ,
            psi=psi if sys.platform.startswith("linux") else _UNSET,
            active_heavy=active_count,
            holds_slot=takes_slot,
            home=home,
        )
        run_env = dict(os.environ)
        if takes_slot:
            run_env["PE_HEAVY_GRANT"] = make_heavy_grant(
                kind=options.kind, slot=slot_idx, home=home, workers=workers
            )
        capped, capped_env = cap_local_workers(command, run_env, workers=workers)
        exit_code = 130
        prev_sigterm = signal.getsignal(signal.SIGTERM)
        signal.signal(signal.SIGTERM, lambda *_: sys.exit(143))
        child = subprocess.Popen(capped, env=capped_env, start_new_session=True)
        try:
            exit_code = child.wait()
            return exit_code
        except KeyboardInterrupt:
            exit_code = 130
            raise
        except SystemExit as exc:
            exit_code = exc.code if isinstance(exc.code, int) else 143
            raise
        finally:
            signal.signal(signal.SIGTERM, prev_sigterm)
            try:
                os.killpg(child.pid, signal.SIGTERM)
            except ProcessLookupError:
                pass
            write_check_receipt(
                kind=options.kind,
                argv=argv_label,
                exit_code=exit_code,
                start_utc=start_utc,
                end_utc=_utc_now(),
                wall_s=time.monotonic() - start_mono,
                wait_s=wait_s,
                workers_granted=workers,
                psi_cpu_avg10_at_start=psi_avg10,
            )


def cmd_grant(argv):
    parser = argparse.ArgumentParser(prog="reservation.py grant")
    parser.add_argument("--json", action="store_true", dest="as_json")
    parser.add_argument("--home", type=Path)
    parser.add_argument("--holds-slot", action="store_true")
    options = parser.parse_args(argv)
    reading = grant_reading(home=options.home, holds_slot=options.holds_slot)
    print(json.dumps(reading) if options.as_json else str(reading["workers"]))
    return 0


def cmd_slot(argv):
    """Direct heavy-slot wrapper for package scripts, verify, gate, codegen, and TLC (never refuses delegated threads)."""
    parser = argparse.ArgumentParser(prog="reservation.py slot")
    parser.add_argument("kind", choices=[*SLOT_KINDS, "browser"])
    parser.add_argument("--wait", type=float, default=_default_slot_wait())
    parser.add_argument("--home", type=Path)
    split = argv.index("--") if "--" in argv else len(argv)
    options = parser.parse_args(argv[:split])
    raw_command = argv[split + 1:]
    if not raw_command or not 0 <= options.wait <= MAX_WAIT:
        parser.error(f"needs -- command and a wait between 0 and {int(MAX_WAIT)} seconds")
    command = _resolve_command(raw_command)
    if os.name != "nt":
        return run_posix(options, command, raw_argv=raw_command)
    # Windows keeps today's direct-run behaviour: inherit outer grant if present, export static cap, write receipt.
    win_home = (options.home or Path(os.environ.get("LOCALAPPDATA") or Path.home() / "AppData" / "Local")
                / "Positive Energy" / "Pe.Tools" / "machine-reservations-v1").resolve()
    if os.environ.get("PE_MACHINE_RESERVATION_JOB") or inherited_heavy_grant(win_home, os.environ):
        capped, capped_env = cap_local_workers(command, os.environ)
        return subprocess.call(capped, env=capped_env)
    workers = worker_cap(env=os.environ)
    grant_str = make_heavy_grant(kind=options.kind, slot=0, home=win_home, workers=workers)
    capped, capped_env = cap_local_workers(command, {**os.environ, "PE_HEAVY_GRANT": grant_str}, workers=workers)
    start_mono = time.monotonic()
    start_utc = _utc_now()
    exit_code = 130
    try:
        exit_code = subprocess.call(capped, env=capped_env)
        return exit_code
    finally:
        write_check_receipt(
            kind=options.kind,
            argv=raw_command,
            exit_code=exit_code,
            start_utc=start_utc,
            end_utc=_utc_now(),
            wall_s=time.monotonic() - start_mono,
            wait_s=0.0,
            workers_granted=workers,
            psi_cpu_avg10_at_start=None,
        )


def cmd_hold(argv):
    """Hold one heavy slot until stdin closes (used by Vitest globalSetup for direct vp test runs)."""
    parser = argparse.ArgumentParser(prog="reservation.py hold")
    parser.add_argument("kind", choices=[*SLOT_KINDS, "browser"])
    parser.add_argument("--wait", type=float, default=_default_slot_wait())
    parser.add_argument("--home", type=Path)
    parser.add_argument("--argv-json", default="[]")
    options = parser.parse_args(argv)
    if not 0 <= options.wait <= MAX_WAIT:
        parser.error(f"wait must be between 0 and {int(MAX_WAIT)} seconds")
    try:
        caller_argv = json.loads(options.argv_json)
        if not isinstance(caller_argv, list):
            caller_argv = []
    except ValueError:
        caller_argv = []
    home = slot_home(options.home) if os.name != "nt" else (
        options.home or Path(os.environ.get("LOCALAPPDATA") or Path.home() / "AppData" / "Local")
        / "Positive Energy" / "Pe.Tools" / "machine-reservations-v1"
    ).resolve()
    grant = inherited_heavy_grant(home, os.environ)
    if grant is not None:
        print(json.dumps({"grant": os.environ["PE_HEAVY_GRANT"], "workers": grant["workers"],
                          "slot": grant.get("slot"), "inherited": True}), flush=True)
        sys.stdin.readline()
        return 0
    if os.name == "nt":
        workers = worker_cap(env=os.environ)
        grant_str = make_heavy_grant(kind=options.kind, slot=None, home=home, workers=workers)
        start_mono = time.monotonic()
        start_utc = _utc_now()
        exit_code = 1
        print(json.dumps({"grant": grant_str, "workers": workers, "slot": None, "inherited": False}), flush=True)
        try:
            raw_line = sys.stdin.readline()
            text = raw_line.strip()
            if re.fullmatch(r"-?\d+", text):
                exit_code = int(text)
            elif raw_line == "":
                exit_code = 1
            else:
                exit_code = 0
            return 0
        finally:
            write_check_receipt(
                kind=options.kind, argv=caller_argv or ["vitest"], exit_code=exit_code,
                start_utc=start_utc, end_utc=_utc_now(), wall_s=time.monotonic() - start_mono,
                wait_s=0.0, workers_granted=workers, psi_cpu_avg10_at_start=None,
            )
    wait_started = time.monotonic()
    deadline = wait_started + options.wait
    floor = HEADROOM + BUDGETS.get(options.kind, 4) * GIB
    takes_slot = options.kind in HEAVY_KINDS
    lock = heavy_slot_lock(home, deadline, kind=options.kind, argv=caller_argv or ["vitest"]) if takes_slot else nullcontext((None, 0.0, None))
    prev_sigterm = signal.getsignal(signal.SIGTERM)
    signal.signal(signal.SIGTERM, lambda *_: sys.exit(143))
    try:
        with lock as (slot_idx, _slot_wait, active_count):
            if not _wait_posix_floor(options.kind, floor, deadline):
                return 3
            start_mono = time.monotonic()
            start_utc = _utc_now()
            wait_s = start_mono - wait_started
            psi = read_linux_cpu_psi() if sys.platform.startswith("linux") else None
            psi_avg10 = round(psi[0], 2) if psi is not None else None
            workers = granted_workers(
                env=os.environ,
                psi=psi if sys.platform.startswith("linux") else _UNSET,
                active_heavy=active_count,
                holds_slot=takes_slot,
                home=home,
            )
            grant_str = make_heavy_grant(kind=options.kind, slot=slot_idx, home=home, workers=workers)
            print(json.dumps({"grant": grant_str, "workers": workers, "slot": slot_idx, "inherited": False}), flush=True)
            exit_code = 1
            try:
                line = sys.stdin.readline()
                text = line.strip()
                if re.fullmatch(r"-?\d+", text):
                    exit_code = int(text)
                elif line == "":
                    # Parent closed stdin without sending an exit status (crash or abrupt kill).
                    exit_code = 1
                else:
                    exit_code = 0
                return 0
            except KeyboardInterrupt:
                exit_code = 130
                return 130
            except SystemExit as exc:
                exit_code = exc.code if isinstance(exc.code, int) else 143
                return exit_code
            finally:
                write_check_receipt(
                    kind=options.kind,
                    argv=caller_argv or ["vitest"],
                    exit_code=exit_code,
                    start_utc=start_utc,
                    end_utc=_utc_now(),
                    wall_s=time.monotonic() - start_mono,
                    wait_s=wait_s,
                    workers_granted=workers,
                    psi_cpu_avg10_at_start=psi_avg10,
                )
    finally:
        signal.signal(signal.SIGTERM, prev_sigterm)


def main(argv=None):
    args = sys.argv[1:] if argv is None else list(argv)
    if args and args[0] == "grant":
        return cmd_grant(args[1:])
    if args and args[0] == "slot":
        return cmd_slot(args[1:])
    if args and args[0] == "hold":
        return cmd_hold(args[1:])
    return run(args)


if __name__ == "__main__":
    try:
        sys.exit(main())
    except (OSError, ValueError, TimeoutError, sqlite3.Error) as error:
        print(f"HOLD: {error}", file=sys.stderr)
        sys.exit(3)
