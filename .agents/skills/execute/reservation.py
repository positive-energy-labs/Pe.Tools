"""Heavy-command admission on Linux. One user/machine namespace across all checkouts.

Two lanes, suite and build, run one command each. A suite may use the whole machine. A build gets a quarter
of the cores, which everything it starts inherits, so it cannot starve the suite beside it.
A command takes one lane, so it never holds one while it waits for the other. Keep it so: a holder that waits
blocks everyone behind it.
`run` wraps a command and stops its process group on exit. `take_lane` and `hold` give the lane to a process
that is already running, until it exits; the repo's own scripts use those (`ts/scripts/lane.ts`, `tools/workstation.py`).
On non-Linux hosts (including Windows), commands run directly without queuing or memory checks.
"""
import argparse
import json
import os
from pathlib import Path
import shutil
import signal
import subprocess
import sys
import threading
import time

GIB = 2**30
BUDGETS = {"codegen": 4, "build": 4, "suite": 4, "browser": 4}
LANES = {"codegen": "build", "build": "build", "suite": "suite", "browser": "suite"}
ADMIT_ONLY = ("revit-test", "revit-drive")
HEADROOM = 4 * GIB
LIGHT_WORKERS = "2"
UNLIMITED = 2**31
REMIND_S = 300
CHECKOUT = Path(__file__).resolve().parents[3]
_held = []  # the lane's lock lives as long as this process


def capacity():
    for line in Path("/proc/meminfo").read_text(encoding="utf-8", errors="replace").splitlines():
        if line.startswith("MemAvailable:"):
            return int(line.split()[1]) * 1024
    raise OSError("MemAvailable missing from /proc/meminfo")


def core_threads():
    """This process's CPUs, grouped by physical core."""
    cores = {}
    for cpu in sorted(os.sched_getaffinity(0)):
        try:
            core = Path(f"/sys/devices/system/cpu/cpu{cpu}/topology/thread_siblings_list").read_text()
        except OSError:
            core = cpu
        cores.setdefault(core, []).append(cpu)
    return list(cores.values())


def build_cpus(cores=None):
    """The last cores, a quarter of the machine; empty, meaning no limit, with fewer than four."""
    cores = core_threads() if cores is None else cores
    return [cpu for core in cores[len(cores) - len(cores) // 4:] for cpu in core]


def pin(pid, cpus):
    # FOOTGUN: Linux affinity is per thread, so a running Node process needs every one of its threads set.
    for thread in os.listdir(f"/proc/{pid}/task"):
        try:
            os.sched_setaffinity(int(thread), cpus)
        except ProcessLookupError:
            pass


def alive(pid):
    try:
        os.kill(pid, 0)
    except ProcessLookupError:
        return False
    except PermissionError:
        pass
    if sys.platform == "linux":
        try:
            stat = Path(f"/proc/{pid}/stat").read_text(encoding="utf-8", errors="replace")
            if stat.rpartition(")")[2].split()[0] in ("Z", "X", "x"):
                return False
        except (OSError, IndexError):
            return False
    return True


def lane_home(home=None):
    chosen = home or os.environ.get("PE_MACHINE_RESERVATION_HOME")
    if chosen:
        return Path(chosen).resolve()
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
        print(f"Waiting {now - self.started:.0f}s for this machine's {self.lane} lane, which runs one command at a time "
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


def acquire(kind, home, deadline, pid, command):
    """Wait for the kind's lane and memory, then record the holder and limit `pid` if it builds."""
    lane = LANES[kind]
    queue = Queue(home, lane)
    _held.append(flock_lane(home, lane, deadline, queue))
    floor = HEADROOM + BUDGETS[kind] * GIB
    while (free := capacity()) < floor:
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
    """Not on Linux, inside a lane already, or on a CI runner that belongs to one job."""
    return sys.platform != "linux" or bool(os.environ.get("PE_MACHINE_LANE") or os.environ.get("GITHUB_ACTIONS"))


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
                                     + "; pe-sdk session owns SDK lifetimes")
    parser.add_argument("kind", choices=["light", *BUDGETS, *ADMIT_ONLY])
    parser.add_argument("--wait", type=float, default=UNLIMITED, help="give up after this many seconds in the queue; default: wait")
    parser.add_argument("--owns-suite", action="store_true")
    parser.add_argument("--home", type=Path)
    split = argv.index("--") if "--" in argv else len(argv)
    options = parser.parse_args(argv[:split])
    if options.kind in ADMIT_ONLY:
        print(f"REFUSE {options.kind}: admit-only; pe-sdk session owns SDK lifetimes", file=sys.stderr)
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
    return subprocess.call(command) if unqueued() else run_posix(options, command)


def run_posix(options, command):
    """Run one command in its lane and stop its process group when it exits or this process is stopped."""
    spawning = False
    stopped = False

    def on_term(*_):
        nonlocal stopped
        stopped = True
        if not spawning:
            raise SystemExit(143)

    signal.signal(signal.SIGTERM, on_term)
    acquire(options.kind, lane_home(options.home), time.monotonic() + options.wait, os.getpid(), command)
    spawning = True
    try:
        child = subprocess.Popen(command, start_new_session=True)
    finally:
        spawning = False
    try:
        if stopped:
            sys.exit(143)
        return child.wait()
    finally:
        signal.signal(signal.SIGTERM, signal.SIG_IGN)
        try:
            os.killpg(child.pid, signal.SIGTERM)
        except ProcessLookupError:
            pass
        try:
            child.wait(timeout=2)
        except subprocess.TimeoutExpired:
            try:
                os.killpg(child.pid, signal.SIGKILL)
            except ProcessLookupError:
                pass
            try:
                child.wait(timeout=1)
            except subprocess.TimeoutExpired:
                pass


if __name__ == "__main__":
    try:
        if sys.argv[1:2] == ["hold"]:
            sys.exit(hold(sys.argv[2], int(sys.argv[3]), sys.argv[4:]))
        sys.exit(run(sys.argv[1:]))
    except (OSError, ValueError, TimeoutError) as error:
        print(f"HOLD: {error}", file=sys.stderr)
        sys.exit(3)
