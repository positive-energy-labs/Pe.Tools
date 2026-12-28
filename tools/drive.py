"""The one way to write a live drive: named steps that stop at the first failure and leave a verdict.

    import sys; sys.path.insert(0, "tools")
    from drive import Drive

    with Drive("rooms") as d:                                          the run name gets the time added
        d.setup("--web", "--model", MODEL)                             acceptance.py setup, in Revit 2026
        doc = d.document()                                             wait until the Host lists the model
        roster = d.read("roster", "rooms.roster", doc=doc)             one Host read
        house = d.value("house", "rooms.house", doc)                   what a page shows for one of its reads
        d.act("preview", "rooms.draw.preview", {"work": work}, doc)    one action, followed to its end
        made = d.script("make-duct", 'Result(new { n = 1 });', doc)    C# in Revit; returns the Result(...) value
        d.check("one duct", made["n"] == 1, made)
        d.command("page", "node", "page.ts", d.origin, limit=300)      any program, output kept
        d.test("lifecycle", "*LifecycleTests*", 2025)                  pe-revit test that must run and pass something
        hub = d.central("hub", locals=2)                               a central this run owns, and open locals of it
        b = d.peer("b", "--host-only")                                 a second run with its own Host

Every step takes a name first and a time limit in seconds (`limit`). Drive prints PASS or FAIL per step and
stops at the first FAIL with what it did, why it failed, the end of the output and the evidence path.
Leaving the block writes ev/verdict.json and exits 1 unless all passed. A job queue that sets JOB_RESULT_FILE also gets the
verdict there, as one more line of JSON per drive. A pass tears down the run it set up.
Evidence is .artifacts/accept/<run>/ev, one numbered file per step. Do not catch a step's failure.
To prove a refusal, say what it must mention: d.act(..., refused="unsaved"), d.sdk(..., refused="unsaved") or d.http(..., status=409).
It prints REFUSED (expected); any other refusal, or a success, is a FAIL. A fault that is on record and that the drive must get past
goes in `known`: d.act(..., known={"D-28": "doc.background-no-window"}) prints KNOWN FAULT D-28, and the verdict lists it as open.
Revit 2026 loads only our add-ins and Autodesk's, so it starts faster and no other add-in can interfere. Add
"--all-addins" to setup only when the check is about another add-in. "--year", "2025" needs it too and loads them all.
A failure after setup leaves Revit open. Fix it and run the same command again: that hot reloads your C# (or restarts
Revit when it must), reopens a clean model copy and runs the steps from the top. When only TypeScript changed it restarts
the Host and keeps Revit; the Host's port can change, so read d.origin again, and reload any page left open. When the setup
arguments, dotnet/Pe.Shared.HostContracts or ts/pnpm-lock.yaml changed, or Revit will not close its active model, it tears
down and sets up again by itself. Any other drive of the same owner closes what a failed one left open.
A drive takes over and closes only the runs of its own owner: the thread that queued the job (JOB_THREAD), or whoever starts drives by hand.
A fleet job that does not know its thread owns only what it started itself. While a run of another owner has its Revit open here, a
drive that has to set up stops first and names that run, its owner and the teardown command.
A fleet job that does not know its thread always closes its Revit at the end, also after a failure and with --session or --keep, since
nobody could take it over. After a failure the Revit journals stay in the evidence folder.
A drive in a fleet job ends itself 4 minutes before fleet ends the job, whatever it is waiting for, setup included: it fails, keeps the
journals and closes its Revit, also with --session or --keep. A setup or restart under way gets 2 of those minutes to finish, because a Revit cut off
while it starts is not on record yet and teardown will not close it. Fleet says in JOB_ENDS when it ends the job, so a command
never sets it. A job that holds a Revit seat and has neither JOB_ENDS nor --when-idle refuses to start.
`d.central(name, source, locals=2)` copies a workshared model (an alias or a path; by default the first model of setup), opens
the copy detached, saves that as a new central and opens locals of it, attached, so they can synchronize with each other and
never with the real project. It returns {"central": path, "locals": [document rows]}; pass a row wherever a step takes `doc`.
Both locals belong to one Revit user. The files are new each run, under the run's docs folder.
`d.peer(name, "--host-only")` returns a Drive on a second Host with its own home: b.read, b.act and b.http call it, b.origin
is its address, and its steps count in this drive. It has no Revit. It always ends with the drive, even when a failure
leaves Revit open, and the next run makes a new one.
`--session <name>` on the command line shares one Revit between different drives: each leaves it open, pass or fail, and the
next drive given the same name takes it over with clean copies of its own models. Any other change to the setup arguments,
such as the year, sets up again, and so does a change to anything Revit is built from that is not C#: a project file, the
SDK version, an embedded file. End it with the teardown command it prints. One drive at a time: a second one given the
name of a session in use fails at once and says which drive has it. A drive outside the session that has to set up ends
every idle run of its owner in this checkout, an idle session too, and the session's next drive then starts a new Revit.
Desktop input does not block a drive by default. With `--when-idle <minutes>`, the drive starts only when nobody has touched the keyboard or mouse for that
long. On a queued job (`JOB_REVIT_SEAT` set), starting while the desk is active writes no `FAIL` line to `JOB_RESULT_FILE` and exits 75 so fleet retries later. At the first touch after that it lets the current step end, starts no other, and closes this run's Revit. Any other failure closes it too,
also with --session or --keep, and its Revit journals stay in the evidence folder. A step that waits in Python stops at once; a program it runs is left to end, so a setup that has begun can still show Revit.
A queued job that holds a Revit seat (`JOB_REVIT_SEAT` set and not `none`) always closes its own Revit at the end (on failure, dialog stop, or `--keep`/`--session`) so it never lingers on the seat.
`Drive(name, needs="windows")` is for a drive that only the PC with private files, older Revit years and cloud models can run: started
on Linux it asks for that PC and exits 5. It cannot tell two Windows PCs apart.
A pass on a reused Revit says so, in a session too: run the drive once more before landing, on a new Revit.
`--keep` leaves Revit open after a pass too.
Commit the drive and send its path to the desk: Windows refuses a command line that carries the script's text.
When Revit shows the same dialog for 15 seconds while a step waits for an action, a program or `until`, the step fails with the
dialog's words and buttons instead of using up its limit. The next run then sets up a new Revit.
A command over its limit is stopped; programs it started can go on until the job ends, since the SDK owns Revit.
"""

import copy, json, os, re, shutil, socket, subprocess, sys, threading, time, traceback, uuid
from contextlib import contextmanager, nullcontext
from pathlib import Path
from urllib.parse import quote, unquote, urlencode

import acceptance, clean

PE_REVIT = ["dotnet", "tool", "run", "pe-revit", "--"]
LOOK_EVERY = 15  # seconds between two looks for a dialog in Revit
TO_CLOSE = 240  # seconds a drive keeps for its own end before fleet ends its job
TO_LAUNCH = 120  # seconds of those that a setup or restart under way may still take
NO_THREAD = "a fleet job without a thread"


class Failed(Exception):
    """A step's failure: why, what it was doing, and the answer. All of it is whole; only a printed line is cut."""

    def __init__(self, why: str, did: str = "", output: str = "", codes: tuple = ()):
        super().__init__(why)
        self.did, self.output, self.codes = did, output, codes


class Deferred(Exception):
    """Nothing was started because the desk is not idle yet; fleet retries on exit 75."""


def ticks_to_utc_iso(ticks: int | str) -> str:
    """Convert .NET UTC ticks (100ns intervals since 0001-01-01) to exact 7-digit ISO-8601 UTC."""
    ticks_since_epoch = int(ticks) - 621355968000000000
    whole, rem_ticks = divmod(ticks_since_epoch, 10_000_000)
    return f"{time.strftime('%Y-%m-%dT%H:%M:%S', time.gmtime(whole))}.{rem_ticks:07d}Z"


def require_cli(name: str, *, timeout: float = 10) -> str:
    """Resolve `name` on PATH and verify `[exe, '--version']` runs. Fails fast before Revit starts if missing or blocked."""
    exe = shutil.which(name)
    hint = f"{name} CLI is unavailable or blocked on this host; Pea live drives must target `--needs windows` (kp-pc)"
    if not exe:
        raise Failed(f"{hint} ({name} not found on PATH)")
    try:
        done = subprocess.run([exe, "--version"], capture_output=True, text=True,
                              encoding="utf-8", errors="replace", timeout=timeout)
    except (OSError, subprocess.TimeoutExpired) as error:
        raise Failed(f"{hint} ({exe}: {error})") from None
    if done.returncode != 0:
        detail = (done.stderr or done.stdout or "").strip()
        raise Failed(f"{hint} ({exe} --version exited {done.returncode})", output=detail)
    return exe


def text_of(value) -> str:
    return value if isinstance(value, str) else json.dumps(value, indent=2, default=str)


def tail(text: str, lines: int = 25) -> str:
    return "\n".join("    " + line[:300] for line in text.strip().splitlines()[-lines:])


def short(text: str, limit: int = 600) -> str:
    return text if len(text) <= limit else f"{text[:limit]} (cut, {len(text)} characters)"


def reason(body) -> str:
    """The Host's own words for a refusal or a failure."""
    error = body.get("error") if isinstance(body, dict) else None
    return f"{error.get('code')}: {error.get('message')}" if isinstance(error, dict) else str(error or text_of(body))


def read_json(path: Path):
    return json.loads(path.read_text(encoding="utf-8-sig"))


def hold(session: str, drive: str):
    """Take a session's lock and return the open file that keeps it, or None when another drive has it. The OS frees it
    when the file closes or its process ends, however it ends."""
    path = acceptance.CHECKOUT / ".artifacts/drive-sessions" / f"{session}.lock"
    path.parent.mkdir(parents=True, exist_ok=True)
    file = os.fdopen(os.open(path, os.O_RDWR | os.O_CREAT), "r+", encoding="utf-8")
    try:
        if os.name == "nt":
            import msvcrt
            os.lseek(file.fileno(), 1 << 20, os.SEEK_SET)  # Windows refuses reads of a locked byte, so lock one past the text
            msvcrt.locking(file.fileno(), msvcrt.LK_NBLCK, 1)
            os.lseek(file.fileno(), 0, os.SEEK_SET)
        else:
            import fcntl
            fcntl.flock(file, fcntl.LOCK_EX | fcntl.LOCK_NB)
    except OSError:
        file.close()
        return None
    file.truncate(0)
    file.write(f"drive {drive}, process {os.getpid()}")
    file.flush()
    return file


def holder(session: str) -> str:
    time.sleep(0.2)  # a drive that has just taken the lock is still writing its name
    return (acceptance.CHECKOUT / ".artifacts/drive-sessions" / f"{session}.lock").read_text(encoding="utf-8")


def active_session_id_for(run: str) -> str:
    try:
        state = acceptance.load(run)
    except Exception:
        return f"acc-{run}"
    active = state.get("activeSession")
    if isinstance(active, str) and active:
        return active
    sessions = state.get("sessions") or []
    return sessions[-1] if sessions else f"acc-{run}"


def own_sessions(sessions: list[dict], run: str, session_id: str | None = None) -> list[dict]:
    """The rows of this run's own Revit. Uses the active replacement launchId after --restart."""
    target = (session_id or active_session_id_for(run)).lower()
    return [row for row in sessions if (row.get("sdkSessionId") or "").lower() == target]


def own_document(sessions: list[dict], run: str, names: set[str], key: str = "", session_id: str | None = None) -> tuple[dict | None, str]:
    """The document with that key, or else of that name, in this run's own Revit, or None and why. A Host can list a Revit that a person opened too."""
    match = lambda rows: [doc for row in rows for doc in row["openDocuments"] or [] if names & {
        doc["title"].lower(), doc["key"].lower(), Path(doc["path"] or "").name.lower()}]
    target = session_id or active_session_id_for(run)
    own = own_sessions(sessions, run) if session_id is None else own_sessions(sessions, run, session_id)
    found = [doc for row in own for doc in row["openDocuments"] or [] if doc["key"].lower() == key] or match(own)
    if len(found) == 1:
        return found[0], ""
    if found:
        return None, f"{len(found)} open documents have that name, ask for one by its key: " + ", ".join(
            f"{doc['key']} ({doc['path'] or doc['title']})" for doc in found)
    why = f"this run's Revit (session {target}) " + ("has no such document open" if own else "is not listed, so nothing was taken")
    return None, why + ("; another session has a document of that name" if match(sessions) else "")


def seconds_since_input() -> float:
    """How long ago a person last used the keyboard or mouse of this Windows desktop."""
    if os.name != "nt":
        raise Failed("--when-idle works on Windows only")
    import ctypes
    kernel, user = ctypes.WinDLL("kernel32"), ctypes.WinDLL("user32")
    mine, seen = ctypes.c_uint32(), (ctypes.c_uint32 * 2)(8, 0)  # LASTINPUTINFO: its size, then the tick of the last input
    kernel.WTSGetActiveConsoleSessionId.restype = kernel.GetTickCount.restype = ctypes.c_uint32
    # Another session's input is invisible here, so a background session would always look idle.
    if not kernel.ProcessIdToSessionId(os.getpid(), ctypes.byref(mine)) or mine.value != kernel.WTSGetActiveConsoleSessionId():
        raise Failed("this drive is not in the desktop session a person uses, so it cannot see whether they are here")
    if not user.GetLastInputInfo(ctypes.byref(seen)):
        raise Failed("Windows did not say when it last had input")
    return ((kernel.GetTickCount() - seen[1]) & 0xFFFFFFFF) / 1000


class Drive:
    def __init__(self, name: str, needs: str | None = None):
        sys.stdout.reconfigure(encoding="utf-8", errors="replace")
        if needs and os.name != "nt":
            script = Path(sys.argv[0]).resolve().relative_to(acceptance.CHECKOUT).as_posix()
            print("NEEDS " + json.dumps({"capability": needs, "ref": acceptance.git("rev-parse", "HEAD"), "argv": ["python", script, *sys.argv[1:]]}), flush=True)
            sys.exit(5)
        if os.name == "nt" and "RestoreConfigFile" not in os.environ:  # the builds of a drive need the SDK's private feed
            sys.exit(subprocess.run([sys.executable, str(acceptance.CHECKOUT / "tools/workstation.py"), "with-sdk-source", "--",
                                     sys.executable, *sys.orig_argv[1:]]).returncode)
        self.keep_open = "--keep" in sys.argv or os.environ.get("PE_KEEP_WARM") == "1"
        if "--keep" in sys.argv:
            sys.argv.remove("--keep")
        self.reuse_session = "--reuse" in sys.argv or os.environ.get("PE_KEEP_WARM") == "1"
        if "--reuse" in sys.argv:
            sys.argv.remove("--reuse")
        self.session = None
        if "--session" in sys.argv:
            at = sys.argv.index("--session")
            _, self.session = sys.argv[at:at + 2]
            del sys.argv[at:at + 2]
        self.watch = {"minutes": None, "since": None, "back": False,  # peers share it
                      "ending": threading.Lock(), "late": None, "running": None}
        if "--when-idle" in sys.argv:
            at = sys.argv.index("--when-idle")
            self.watch["minutes"] = float(sys.argv[at + 1])
            del sys.argv[at:at + 2]
        if "JOB_REVIT_SEAT" in os.environ:  # fleet sets it for every queued job, but may not say which thread queued it
            os.environ.setdefault("JOB_THREAD", f"{NO_THREAD} ({uuid.uuid4().hex[:8]})")  # drives this one starts get it too
        self.given, self.owner = name, os.environ.get("JOB_THREAD")
        self.alone = (self.owner or "").startswith(NO_THREAD)
        self.name, self.verdict = self.session or name, f"verdict-{name}" if self.session else "verdict"
        self.steps: list[dict] = []
        self.peers: list[str] = []
        self.last = self.asks = None
        self.look_at = 0.0

    def use(self, run: str) -> None:
        self.run, self.root = run, acceptance.run_dir(run)
        self.evidence = self.root / "ev"
        self.evidence.mkdir(parents=True, exist_ok=True)

    def left_open(self) -> list[str]:
        """Runs in this checkout that were set up and never torn down, and whose drive has ended. Newest last.
        A session's runs are listed whether or not its drive has ended: its lock says that."""
        records = [f for f in (acceptance.CHECKOUT / ".artifacts/accept").glob("*/ev/open.json")
                   if (f.parents[1] / "run.json").is_file() and not (f.parent / "teardown.json").is_file()
                   and (row := read_json(f))["driver"] != os.getpid() and (row.get("session") or not acceptance.pid_alive(row["driver"]))]
        return [f.parents[1].name for f in sorted(records, key=lambda f: f.stat().st_mtime)]

    def end_idle_runs(self) -> None:
        for run in self.left_open():
            row = read_json(acceptance.run_dir(run) / "ev/open.json")
            session, owner = row.get("session"), row.get("owner")
            lock = nullcontext() if session in (None, self.session) else hold(session, self.given)
            if not lock:
                print(f"  leaving {run} alone: session {session} is in use by {holder(session)}", flush=True)
                continue
            with lock:
                if owner == self.owner:
                    self.teardown(run)
                    continue
                whose = f"it belongs to {owner or 'a drive started by hand'}"
                if set(acceptance.load(run).get("revitPids", [])) & set(acceptance.revit_pids()):
                    with self.step("no Revit of another owner is open here"):
                        raise Failed(f"{run} still has its Revit open and {whose}, so nothing was set up. "
                                     f"If its owner is done with it: python tools/acceptance.py teardown {run}")
                print(f"  leaving {run} alone: {whose}, and its Revit is gone", flush=True)

    def opened(self) -> dict:
        record = self.evidence / "open.json"
        return read_json(record) if record.is_file() else {}

    def record(self, args: list[str], ready: bool) -> None:
        record = self.root / "ev/open.json"
        record.parent.mkdir(parents=True, exist_ok=True)
        pending = record.with_suffix(".tmp")
        pending.write_text(json.dumps(
            {"drive": self.name, "session": self.session, "owner": self.owner, "args": args, "ready": ready, "driver": os.getpid()}), encoding="utf-8")
        pending.replace(record)

    def __enter__(self):
        if self.session and not (lock := hold(self.session, self.given)):
            sys.exit(f"FAIL session {self.session} is in use by {holder(self.session)}. Run this command again when that drive has ended.")
        self.lock = lock if self.session else None
        mine = [run for run in self.left_open() if (row := read_json(acceptance.run_dir(run) / "ev/open.json"))["drive"] == self.name
                and (row.get("session"), row.get("owner")) == (self.session, self.owner)]
        self.reused = bool(mine)
        self.tag = f"{time.strftime('%H%M%S')}-" if mine else ""
        self.use(mine[-1] if mine else f"{self.name}-{time.strftime('%m%d-%H%M%S')}")
        if mine:
            before = self.opened()
            self.record(before["args"], before["ready"])  # this process drives it now, so no other drive may close it
        self.commit = acceptance.git("rev-parse", "HEAD")
        self.edited = acceptance.git("status", "--porcelain").splitlines()
        print(f"DRIVE {self.run} at {self.commit[:9]}{' with local edits' if self.edited else ''}", flush=True)
        if ends := os.environ.get("JOB_ENDS"):
            timer = threading.Timer(max(0, float(ends) - TO_CLOSE - time.time()), self.out_of_time, [float(ends)])
            timer.daemon = True
            timer.start()
        return self

    def __exit__(self, kind, error, trace):
        self.watch["ending"].acquire()  # never returns once the time is up: out_of_time ends the process
        self.end(error, trace)

    def out_of_time(self, ends: float) -> None:
        """End the drive from its own thread, since the drive's may wait in a read that nothing can interrupt."""
        if not self.watch["ending"].acquire(blocking=False):
            return  # it is ending already
        try:
            self.watch["late"] = threading.get_ident()
            at = f"step {len(self.steps)} ({self.steps[-1]['name']})" if self.steps else "the first step"
            why = f"fleet ends this job in {max(0, ends - time.time()) / 60:.0f} minutes, so the drive ended itself at {at}"
            print(f"OUT OF TIME: {why}", flush=True)
            if self.watch["running"]:
                process, own = self.watch["running"]
                try:
                    process.wait(TO_LAUNCH if own else 0)
                except subprocess.TimeoutExpired:
                    process.kill()
            self.end(Failed(why), None)
        except SystemExit:
            pass
        except BaseException:
            traceback.print_exc()
        finally:
            sys.stdout.flush()
            sys.stderr.flush()
            os._exit(1)

    def park_if_late(self) -> None:
        """Hold the drive's own thread still while out_of_time closes everything."""
        if self.watch["late"] not in (None, threading.get_ident()):
            threading.Event().wait()

    def end(self, error, trace) -> None:
        if isinstance(error, SystemExit) and not error.code and not self.steps and {"-h", "--help"} & set(sys.argv[1:]):
            return  # only the help was asked for; any other end before the first step is a drive that proved nothing
        if isinstance(error, Deferred):
            self.watch["since"] = None
            for run in [None, *self.peers]:
                if (acceptance.run_dir(run or self.run) / "run.json").is_file():
                    try:
                        self.teardown(run)
                    except Failed as stuck:
                        print(f"  teardown during defer failed: {stuck}", flush=True)
            self.keep(self.verdict, {"verdict": "DEFER", "failure": None, "reason": str(error), "run": self.run,
                                     "commit": self.commit, "reused": self.reused, "edited": self.edited,
                                     "knownFaults": [], "steps": self.steps}, numbered=False)
            print(f"DEFER {self.run}: {error} (exit 75, retry later)", flush=True)
            sys.exit(75)
        failure = None
        if error is None and not self.steps:
            failure = "no step ran"
        elif error is not None:
            failure = str(error) if isinstance(error, Failed) else self.between_steps(error, trace)
        queued_seat = os.environ.get("JOB_REVIT_SEAT", "none") not in ("", "none")
        # No failed Revit waits on a desk its person comes back to, in a job that is over, for an owner nobody knows, or on a queued Revit seat.
        shared = bool(failure) and (self.watch["minutes"] is not None or self.watch["late"] or self.alone or queued_seat)
        wanted = bool(self.opened().get("ready")) and (bool(failure) or self.keep_open or bool(self.session))
        left = wanted and not shared and not self.alone and not queued_seat
        if wanted and self.alone:
            print(f"CLOSING {self.run}: fleet did not say which thread queued this job (JOB_THREAD), so nobody could take its Revit over", flush=True)
        elif wanted and queued_seat:
            print(f"CLOSING {self.run}: queued Revit seat ({os.environ.get('JOB_REVIT_SEAT')}) cannot leave an owned Revit open", flush=True)
        self.watch["since"] = None  # closing our own Revit is never held back
        if shared and (self.root / "run.json").is_file() and (home := acceptance.load(self.run).get("home")):
            for journal in Path(home).rglob("journal*.txt"):  # teardown deletes them
                try:
                    shutil.copyfile(journal, self.evidence / f"{journal.parent.parent.name}-{journal.name}")
                except OSError as error:
                    print(f"NOT KEPT {journal.name}: {error}", flush=True)
        if left:
            print(f"LEFT OPEN {self.run}: " + (f"the next drive with --session {self.session} takes it over. To end the session: "
                                               if self.session else "fix it and run the same command again. To stop here instead: ") +
                  f"python tools/acceptance.py teardown {self.run}", flush=True)
        # This run first: a Revit it restarted would read as one the peer started.
        teardown_ran, teardown_failed = False, False
        for run in ([] if left else [None]) + self.peers:
            if not (acceptance.run_dir(run or self.run) / "run.json").is_file():
                continue
            teardown_ran = True
            try:
                self.teardown(run)
            except Failed as stuck:
                teardown_failed = True
                failure = f"{failure}; then teardown: {stuck}" if failure else f"teardown: {stuck}"
        teardown_state = "failed" if teardown_failed else "left" if left else "clean" if teardown_ran else "none"
        verdict = "FAIL" if failure else "PASS"
        known = [{"fault": step["known"], "step": step["step"], "name": step["name"]} for step in self.steps if "known" in step]
        self.keep(self.verdict, {"verdict": verdict, "failure": failure, "run": self.run, "commit": self.commit, "reused": self.reused,
                              "edited": self.edited, "knownFaults": known, "teardown": teardown_state, "steps": self.steps}, numbered=False)
        seconds = sum(step["seconds"] for step in self.steps)
        if results := os.environ.get("JOB_RESULT_FILE"):
            with open(results, "a", encoding="utf-8") as lines:
                lines.write(json.dumps({"check": self.given, "run": self.run, "commit": self.commit, "edited": bool(self.edited), "verdict": verdict,
                                        "failure": failure, "knownFaults": known, "reusedRevit": self.reused, "seconds": round(seconds),
                                        "host": socket.gethostname(), "checkout": str(acceptance.CHECKOUT),
                                        "runDir": str(acceptance.run_dir(self.run)), "teardown": teardown_state,
                                        "steps": [{key: step[key] for key in ("name", "ok", "seconds")} for step in self.steps]}) + "\n")
        print(f"{verdict} {self.run}: {len(self.steps)} steps, {seconds:.0f} s, {self.evidence}"
              + (f"\n  {short(failure)}" if failure else "")
              + "".join(f"\n  still open: {row['fault']}, step {row['step']} ({row['name']})" for row in known)
              + ("\n  This pass reused an open Revit. Run it once more before landing"
                 + (", without --session." if self.session else ", after that teardown." if left else ".")
                 if self.reused and not failure else ""), flush=True)
        if failure:
            sys.exit(1)

    def between_steps(self, error: BaseException, trace) -> str:
        """The drive's own code broke, usually on a field an answer does not have, so show the fields it does have."""
        here = next((f for f in reversed(traceback.extract_tb(trace)) if Path(f.filename).name != "drive.py"), None)
        after = f"after step {len(self.steps)} ({self.steps[-1]['name']})" if self.steps else "before the first step"
        fields = f"\n  last answer has: {sorted(self.last)}" if isinstance(self.last, dict) else ""
        why = f"{type(error).__name__}: {error}"
        print(f"FAIL {after}: {why}\n  at {here and f'{here.filename}:{here.lineno}: {here.line}'}{fields}", flush=True)
        return f"{after}: {why}"

    def wait_for_idle(self) -> None:
        if self.watch["minutes"] is None or self.watch["since"]:
            return
        with self.step(f"nobody has used this computer for {self.watch['minutes']:g} minutes"):
            self.watch["back"] = True  # until shown otherwise, so a Revit an earlier drive left open is closed
            quiet = seconds_since_input()
            if quiet < self.watch["minutes"] * 60:
                why = f"the last input was {quiet / 60:.1f} minutes ago, so nothing was started"
                if os.environ.get("JOB_REVIT_SEAT"):
                    raise Deferred(why)
                raise Failed(why)
            self.watch.update(since=time.monotonic(), back=False)
            print(f"  the last input was {quiet / 60:.1f} minutes ago", flush=True)

    def yield_to_person(self) -> None:
        self.park_if_late()
        if not self.watch["since"]:
            return
        self.watch["back"] = True  # until shown otherwise: a remote sign-in makes the reading fail, and that is a person too
        if seconds_since_input() < time.monotonic() - self.watch["since"]:
            raise Failed("a person is using this computer again, so this drive stops and closes its Revit")
        self.watch["back"] = False

    def dialog(self) -> dict | None:
        """The window this run's Revit waits on. The Host reads it without Revit's help, so it answers while Revit cannot."""
        if not self.opened().get("ready") or acceptance.load(self.run).get("hostOnly"):
            return None
        query = urlencode({"read": "dialogs", "session": json.dumps({"id": self.active_session_id()})})
        try:
            answer = self.request("GET", f"/instances/readings?{query}", limit=LOOK_EVERY)["body"]
        except Failed:
            return None  # without its Host the step has a failure of its own to report
        if not isinstance(answer, dict):
            return None
        dialogs = answer.get("dialogs") or []
        return next((w for w in dialogs if isinstance(w, dict) and w.get("isModal")), None)

    def stop_at_dialog(self) -> None:
        """Fail the waiting step once two looks in a row find the same dialog."""
        if time.monotonic() < self.look_at:
            return
        before, self.asks = self.asks, self.dialog()
        self.look_at = time.monotonic() + LOOK_EVERY
        if before and self.asks and before.get("hwndHex") and before.get("hwndHex") == self.asks.get("hwndHex"):
            buttons = [button.get("text") or "" for button in self.asks.get("buttons") or []]
            how = (f"Read it again: dotnet tool run pe-revit -- seat dialogs --pid {self.asks.get('pid', '<pid>')} --json. "
                   "This drive's next run starts a clean Revit. To press a button instead: pe-revit seat --help.")
            body = [self.asks["bodyText"]] if self.asks.get("bodyText") else []
            raise Failed(f"Revit is waiting on the dialog {self.asks.get('title')!r}, with buttons {buttons}",
                         output="\n".join([*body, how]))

    @contextmanager
    def step(self, name: str):
        """Time, number and print one step. Any error inside it is that step's failure and ends the drive."""
        row = {"step": len(self.steps) + 1, "name": name, "ok": False, "seconds": 0, "evidence": None}
        self.steps.append(row)
        began = time.monotonic()
        self.asks, self.look_at = None, began + LOOK_EVERY
        try:
            self.yield_to_person()
            yield row
            row["ok"] = True
        except Deferred as deferred:
            row["deferred"] = str(deferred)
            raise
        except Exception as error:
            shown = error if isinstance(error, Failed) else Failed(f"{type(error).__name__}: {error}")
            row["failure"] = str(shown)
            raise Failed(f"step {row['step']} ({name}): {shown}", shown.did, shown.output, shown.codes) from None
        finally:
            row["seconds"] = round(time.monotonic() - began, 1)
            said = ("DEFER" if "deferred" in row else "FAIL" if not row["ok"]
                    else f"KNOWN FAULT {row['known']}" if "known" in row
                    else "REFUSED (expected)" if row.get("refused") else "PASS")
            print(f"{said} {row['step']} {name} {row['seconds']} s", flush=True)
            if "deferred" in row:
                print(f"  why: {short(row['deferred'])}", flush=True)
            elif "failure" in row:
                print(f"  why: {short(str(shown))}" + (f"\n  did: {short(shown.did)}" if shown.did else "")
                      + (f"\n  evidence: {row['evidence']}" if row["evidence"] else "")
                      + (f"\n  output ends:\n{tail(shown.output)}" if shown.output.strip() else ""), flush=True)

    def path(self, name: str, suffix: str, step: int | None = None) -> Path:
        return self.evidence / f"{self.tag}{step or len(self.steps):02d}-{re.sub(r'[^A-Za-z0-9.-]+', '-', name)[:80]}{suffix}"  # Windows ends a path at 260

    def keep(self, name: str, value, *, numbered: bool = True) -> Path:
        """Save a value as evidence and return its path."""
        path = self.path(name, ".json") if numbered else self.evidence / f"{name}.json"
        path.write_text(text_of(value), encoding="utf-8")
        return path

    def check(self, name: str, truth, detail=None) -> None:
        with self.step(name) as row:
            if detail is not None:
                row["evidence"] = str(self.keep(name, detail))
            if not truth:
                raise Failed(f"expected something true, got {truth!r}", output="" if detail is None else text_of(detail))

    def until(self, name: str, probe, limit: float = 60):
        """Call probe until it returns something true, and return that."""
        with self.step(name):
            return self.poll(probe, limit)

    def poll(self, probe, limit: float, showing=lambda: "", why=lambda: ""):
        deadline = time.monotonic() + limit
        while not (value := probe()):
            self.yield_to_person()
            self.stop_at_dialog()
            if time.monotonic() > deadline:
                raise Failed(f"{why() or f'still {value!r}'} after {limit:.0f} s", output=text_of(showing()))
            time.sleep(0.5)
        return value

    # Programs

    def command(self, name: str, *argv, limit: float = 600, cwd=None, env: dict | None = None, codes=(0,)) -> str:
        """Run a program with the run's environment and return its stdout. `env` adds variables; `codes` are fine exits."""
        with self.step(name) as row:
            return self.execute(row, [str(a) for a in argv], limit, cwd, env, codes)

    def execute(self, row: dict, argv: list[str], limit: float, cwd=None, env=None, codes=(0,)) -> str:
        self.park_if_late()
        out, err = self.path(row["name"], ".out"), self.path(row["name"], ".err")
        did = subprocess.list2cmdline(argv)
        variables = self.environment() | (env or {})
        program = sys.executable if argv[0] in ("python", "python3") else shutil.which(argv[0], path=variables.get("PATH"))
        if not program:
            raise Failed(f"{argv[0]} is not on PATH", did)
        row.update(evidence=str(out), argv=argv)
        said = lambda: "\n".join(p.read_text(encoding="utf-8", errors="replace") for p in (out, err))
        with out.open("wb") as stdout, err.open("wb") as stderr:
            start = lambda flags: subprocess.Popen([program, *argv[1:]], creationflags=flags, cwd=cwd or acceptance.CHECKOUT,
                                                   env=variables, stdin=subprocess.DEVNULL, stdout=stdout, stderr=stderr)
            # A remote job ends everything it started, and a run left open needs its Host, seat and reloader next time.
            outlive = getattr(subprocess, "CREATE_BREAKAWAY_FROM_JOB", 0) if "tools/acceptance.py" in argv else 0
            try:
                process = start(outlive)
            except PermissionError:
                if not outlive:
                    raise
                print("  this job forbids breakaway, so Revit will not outlive this shell", flush=True)
                process = start(0)
            # These start, restart or stop Revit, and answer its dialogs themselves.
            own = "tools/acceptance.py" in argv and {"setup", "host", "teardown", "hr"} & set(argv)
            deadline = time.monotonic() + limit
            self.watch["running"] = process, own
            try:
                while (code := self.ended(process, deadline)) is None:
                    if time.monotonic() >= deadline:
                        raise Failed(f"stopped at its limit of {limit:.0f} s", did, said())
                    if not own:
                        self.stop_at_dialog()
            finally:
                if process.poll() is None:
                    process.kill()
                    process.wait()
                self.watch["running"] = None
        row["exit"] = code
        if code not in codes:
            raise Failed(f"exit {code}", did, said())
        return out.read_text(encoding="utf-8-sig", errors="replace")

    @staticmethod
    def ended(process: subprocess.Popen, deadline: float) -> int | None:
        """The program's exit code, or None when it still runs a second from now or at the deadline."""
        try:
            return process.wait(max(0, min(1, deadline - time.monotonic())))
        except subprocess.TimeoutExpired:
            return None

    def environment(self) -> dict:
        state = acceptance.load(self.run) if (self.root / "run.json").is_file() else {"lane": "dev", "home": None}
        return acceptance.env(state) if state["home"] else dict(os.environ)

    def setup(self, *args, limit: float = 1800) -> None:
        if self.watch["minutes"] is None and os.environ.get("JOB_REVIT_SEAT", "none") != "none" and "JOB_ENDS" not in os.environ:
            with self.step("this job says when it ends"):
                raise Failed("fleet did not say when it ends this job (JOB_ENDS), so its Revit could be left open and nothing was started. "
                             "An older fleet does not say it: update fleet, then queue the job again")
        self.wait_for_idle()
        args = [str(arg) for arg in args]
        if self.reuse_session and "--reuse" not in args and "--host-only" not in args:
            args = [*args, "--reuse"]
        if self.reused:
            why = self.unusable(args) or self.reload(args)
            if not why:
                return
            print(f"  setting up again, because {why}", flush=True)
            self.teardown()
            self.reused, self.tag = False, ""
            self.use(f"{self.name}-{time.strftime('%m%d-%H%M%S')}")
        self.end_idle_runs()
        self.record(args, ready=False)
        self.keep("host-code", self.host_code(self.commit), numbered=False)
        self.command("setup", "python", "tools/acceptance.py", "setup", self.run, *args, limit=limit)
        self.record(args, ready=True)

    def unusable(self, args: list[str]) -> str | None:
        before = self.opened()
        if not before["ready"]:
            return "the last setup did not finish"
        if self.settings(before["args"]) != self.settings(args):
            return "the setup arguments changed"
        state = acceptance.load(self.run)
        if not acceptance.pid_alive(state["host"]["pid"]):
            return "its Host has ended"
        if not state.get("hostOnly") and not any(map(acceptance.pid_alive, state.get("revitPids", []))):
            return "its Revit has ended"
        if asks := self.dialog():
            return f"its Revit is waiting on the dialog {asks['title']!r}"
        started = self.host_started_from()
        now = self.host_code(started["base"])
        # Revit loaded these contracts too, and new packages cannot replace files the running Host holds.
        if now["contracts"] != started["contracts"]:
            return "the Host's contracts or packages changed"
        if not state.get("hostOnly") and state.get("web") and now["ts"] != started["ts"]:
            return "TypeScript changed and rebuilding the web app needs Revit closed first"
        # Hot reload reads C# only, and calls any other change no change.
        return ("a file Revit is built from changed, and it is not C#"
                if not state.get("hostOnly") and now["build"] != started.get("build") else None)

    def settings(self, args: list[str]) -> list[str]:
        """The setup arguments a running Revit cannot change: all but its models."""
        return [arg for at, arg in enumerate(args) if arg != "--model" and args[at - 1:at] != ["--model"]]

    def swap_models(self, args: list[str]) -> dict:
        """Replace the open run's model copies with the ones `args` names. Every model must be closed."""
        with self.step("copy the models of this drive"):
            state = acceptance.load(self.run)
            try:
                chosen = acceptance.pick_models(args, state["devYear"])
                acceptance.refuse_model_year(chosen, state["devYear"])
            except SystemExit as refused:
                raise Failed(str(refused)) from None
            for old in state["modelCopies"]:
                old["replaced"] = True  # teardown still proves its source unchanged
            state["docs"] = []
            for model in chosen:
                source, target = Path(model[0]).resolve(), self.root / "docs" / (model[1] if len(model) > 1 else Path(model[0]).name)
                digest = acceptance.copy_hashed(source, target)
                state["modelCopies"].append({"source": str(source), "copy": str(target), "sourceSha256": digest, "copySha256": digest})
                state["docs"].append(str(target))
            acceptance.save(self.run, state)
            self.record(args, ready=True)
            return state

    def host_code(self, base: str) -> dict:
        """The code a Host is made of, and what Revit is built from besides C#, as edits on one commit."""
        build = ("dotnet", ".config", ":(glob)*", ":!*.cs", ":!*.md", ":!dotnet/*Tests/*")  # (glob)* is the files of the root folder
        new = acceptance.git("ls-files", "--others", "--exclude-standard", "--", *build).splitlines()
        return {"base": base, "build": [acceptance.git("diff", base, "--", *build),
                                        *(f"{name} {acceptance.sha256_file(acceptance.CHECKOUT / name)}" for name in new)],
                "contracts": acceptance.git("diff", base, "--", "dotnet/Pe.Shared.HostContracts", "ts/pnpm-lock.yaml"),
                "ts": acceptance.git("diff", base, "--", "ts", ":!ts/pnpm-lock.yaml", ":!ts/tests", ":!ts/products/**/journeys/**")}

    def host_started_from(self) -> dict:
        record = self.evidence / "host-code.json"
        return read_json(record) if record.is_file() else {"base": acceptance.load(self.run)["commit"], "contracts": "", "build": [""], "ts": ""}

    def active_session_id(self) -> str:
        return active_session_id_for(self.run)

    def _adopt_restarted_launch(self, answered: object) -> str:
        current = self.active_session_id()
        if not isinstance(answered, dict):
            return current
        restarted = answered.get("restartedSession")
        new_session = restarted.get("session") if isinstance(restarted, dict) else None
        new_launch = new_session.get("launchId") if isinstance(new_session, dict) else None
        if not isinstance(new_launch, str) or not new_launch or new_launch == current:
            return current
        state = acceptance.load(self.run)
        sessions = list(state.get("sessions") or [])
        if not any(existing.lower() == new_launch.lower() for existing in sessions):
            sessions.append(new_launch)
            state["sessions"] = sessions
        state["activeSession"] = new_launch
        acceptance.save(self.run, state)
        return new_launch

    def reload(self, args: list[str]) -> str | None:
        """Bring an open run to this checkout's code with clean model copies, or say why only a new setup can."""
        state, session = acceptance.load(self.run), self.active_session_id()
        started = self.host_started_from()
        now = self.host_code(started["base"])
        if now["ts"] != started["ts"]:
            self.command("restart Host", "python", "tools/acceptance.py", "host", self.run, limit=1200)
            self.keep("host-code", now, numbered=False)
        if state.get("hostOnly"):
            return None
        listed = self.sdk("list models", "docs", "list", "--launch", session)
        docs_list = listed if isinstance(listed, list) else (listed.get("documents") or [])
        for number, doc in enumerate(docs_list, 1):
            with self.step(f"close model {number}") as row:
                doc_id = (doc.get("key") or {}).get("id") or ""
                fence = doc.get("fence")
                close_args = ["docs", "close", "--launch", session, "--doc-id", str(doc_id)]
                if fence:
                    close_args.extend(["--fence-json", json.dumps(fence)])
                self.pe_revit(row, *close_args)
        edits = acceptance.git("diff", "-U0", state["commit"], "--", "dotnet/*.cs", ":!dotnet/*Tests/*")
        loaded = self.root / "loaded.diff"
        edited = edits != (loaded.read_text(encoding="utf-8") if loaded.exists() else "")
        snapshot = bool(state.get("snapshot"))
        if not snapshot or edited:
            cold = snapshot
            step_name = "restart Revit for C# edits" if snapshot else "hot reload"
            with self.step(step_name) as row:
                answer = self.path("hot-reload", "")
                sdk = ["python", "tools/acceptance.py", "sdk", self.run, answer.name,
                       "session", "hr", "--launch", session, "--project", acceptance.ADDIN_GENERATION]
                receipt = answer.with_name(answer.name + ".json")
                self.execute(row, [*sdk, *(["--restart"] if cold else [])], 600, codes=range(256))
                try:
                    answered = self.envelope(row, receipt, "pe-revit session hr")
                    if isinstance(answered, dict) and (answered.get("restartRequired") or (edited and not cold and not answered.get("applied"))):
                        raise Failed("hot reload requires restart: " + "; ".join(answered.get("reasons") or ["no change applied"]))
                    session = self._adopt_restarted_launch(answered)
                except Failed as refused:
                    if cold:
                        raise
                    receipt.replace(answer.with_name(answer.name + "-refused.json"))
                    print(f"  cannot hot reload, so restarting Revit: {str(refused)[:300]}", flush=True)
                    row["name"] = "restart Revit"
                    self.execute(row, [*sdk, "--restart"], 600)
                    restarted_answer = self.envelope(row, receipt, "pe-revit session hr --restart")
                    session = self._adopt_restarted_launch(restarted_answer)
                loaded.write_text(edits, encoding="utf-8")
        if self.opened()["args"] != args:
            state = self.swap_models(args)
        for number, model in enumerate((m for m in state["modelCopies"] if not (m.get("central") or m.get("replaced"))), 1):
            shutil.copyfile(model["source"], model["copy"])
            self.open_model(f"open model {number}", model["copy"], *acceptance.detach(model["copy"]))
        return None

    def open_model(self, name: str, path, *args, limit: float = 600) -> dict:
        return self.sdk(name, "docs", "open", "--launch", self.active_session_id(), "--path", path,
                        "--links", "allow", *args, "--window", "headless", limit=limit)

    def recent(self, *paths) -> None:
        """List these files or cld:// models as this run's recent models, and wait until the Host does.
        An isolated home keeps its own list, so this PC's stays as it is. The Host reads it again when an open model changes."""
        state = acceptance.load(self.run)
        if not state["home"]:
            raise Failed("recent() writes the list of an isolated home, and this run has none")
        year, rows = int(state["devYear"]), []
        for rank, path in enumerate(map(str, paths), 1):
            cloud = re.fullmatch(r"cld://([^/]+)/\{([^}]+)\}[^/]*/\{([^}]+)\}([^/]+)\.rvt", path)
            rows.append({"path": path, "title": unquote(cloud[4]) if cloud else Path(path).stem, "year": year, "savedYear": None if cloud else year,
                         "rank": rank, "isCloud": bool(cloud), **dict(zip(("region", "projectGuid", "modelGuid"), cloud.groups() if cloud else (None,) * 3))})
        with self.step("list recent models") as row:
            row["evidence"] = str(self.keep("recent models", rows))
            file = Path(state["home"]) / "Revit" / "recents.json"
            file.parent.mkdir(parents=True, exist_ok=True)
            file.write_text(json.dumps(rows), encoding="utf-8")

    def recent_listed(self, path) -> None:
        """Wait until the Host lists this recent model."""
        ask = {"read": "host.resource", "args": {"kind": "sdk", "read": "recents"}}
        self.until(f"the Host lists {Path(str(path)).name}", lambda: any(
            row["path"] == str(path) for row in self.request("POST", "/pe/reads/value", ask)["body"]["value"]["result"]["recents"]), 90)

    def template_central(self, central: Path, local: Path) -> None:
        """Create a real Revit central and one local from Revit's template in this run."""
        folder = central.parent.resolve()
        self.check("central and local belong to this run", folder.is_relative_to(self.root.resolve() / "docs")
                   and local.parent.resolve() == folder, {"central": str(central), "local": str(local)})
        missing = self.script("make a central and a local of it", """using Autodesk.Revit.DB;
var path = Arg<string>("central");
var seed = app.Application.NewProjectDocument(app.Application.DefaultProjectTemplate);
seed.EnableWorksharing("Shared Levels and Grids", "Workset1");
var save = new SaveAsOptions();
save.SetWorksharingOptions(new WorksharingSaveAsOptions { SaveAsCentral = true });
seed.SaveAs(path, save);
var missing = ExternalFileUtils.GetAllExternalFileReferences(seed)
    .Select(id => ExternalFileUtils.GetExternalFileReference(seed, id))
    .Where(file => file.GetLinkedFileStatus() is LinkedFileStatus.NotFound or LinkedFileStatus.Invalid)
    .Select(file => ModelPathUtils.ConvertModelPathToUserVisiblePath(file.GetAbsolutePath())).Where(file => file != "").ToArray();
seed.Close(false);
WorksharingUtils.CreateNewLocal(ModelPathUtils.ConvertUserVisiblePathToModelPath(path), ModelPathUtils.ConvertUserVisiblePathToModelPath(Arg<string>("local")));
Result(new { missing });
""", self.document(), input={"central": str(central), "local": str(local)})["missing"]
        for file in map(Path, missing):
            self.check(f"the missing {file.name} belongs in this run", file.resolve().is_relative_to(folder), str(file))
            file.write_text("", encoding="utf-8")

    def central(self, name: str, source: str | Path | None = None, *, locals: int = 2, limit: float = 1200) -> dict:
        """Make a central this run owns from a copy of a workshared model, and open locals of it, attached."""
        with self.step(f"copy {name}") as row:
            state = acceptance.load(self.run)
            if state.get("hostOnly"):
                raise Failed("a central needs Revit, and this run is --host-only")
            try:
                chosen = acceptance.pick_models(["--model", str(source or next(m for m in state["modelCopies"] if not m.get("replaced"))["source"])], state["devYear"])
                acceptance.refuse_model_year(chosen, state["devYear"])
            except SystemExit as refused:
                raise Failed(str(refused)) from None
            original = Path(chosen[0][0]).resolve()
            if not acceptance.detach(original):
                raise Failed(f"{source or 'the first model of setup'} is not a workshared model on this machine")
            folder = self.root / "docs" / f"{self.tag}{name}"
            folder.mkdir()
            start, central = folder / f"{name}-start.rvt", folder / f"{name}.rvt"
            digest = acceptance.copy_hashed(original, start)
            row["evidence"] = str(folder)
            if all(m["source"] != str(original) for m in state["modelCopies"]):  # teardown proves each source unchanged
                state["modelCopies"].append({"source": str(original), "copy": str(start), "sourceSha256": digest,
                                             "copySha256": digest, "central": True})
                acceptance.save(self.run, state)
        opened = self.open_model(f"open {name} detached", start, "--detach", limit=limit)
        opened_doc = opened.get("document") or opened
        doc_id = (opened_doc.get("key") or {}).get("id") or ""
        save_args = ["docs", "save", "--launch", self.active_session_id(),
                     "--doc-id", str(doc_id),
                     "--mode", "save-as", "--target", central, "--save-as-worksets"]
        if opened_doc.get("fence"):
            save_args.extend(["--fence-json", json.dumps(opened_doc["fence"])])
        self.sdk(f"save {name} as a new central", *save_args, limit=limit)
        # A source that was e-transmitted passes that flag on, and Revit makes no local of a transmitted model.
        paths = [folder / f"{name}-local-{number}.rvt" for number in range(1, locals + 1)]
        self.script(f"create locals of {name}", """using Autodesk.Revit.DB;
using Newtonsoft.Json.Linq;
var central = ModelPathUtils.ConvertUserVisiblePathToModelPath(Arg<string>("central"));
var links = TransmissionData.ReadTransmissionData(central);
if (links is { IsTransmitted: true }) {
    links.IsTransmitted = false;
    TransmissionData.WriteTransmissionData(central, links);
}
foreach (var local in (JArray)Input["locals"]!)
    WorksharingUtils.CreateNewLocal(central, ModelPathUtils.ConvertUserVisiblePathToModelPath(local.ToString()));
Result(new { made = true });
""", self.document(), input={"central": str(central), "locals": [str(path) for path in paths]}, limit=limit)
        rows = []
        for path in paths:
            opened = self.open_model(f"open {path.stem}", path, limit=limit)
            opened_doc = opened.get("document") or opened
            opened_central = (opened_doc.get("key") or {}).get("centralPath") or opened_doc.get("centralPath")
            self.check(f"{path.stem} belongs to this run's central", acceptance.same_path(opened_central, str(central)), opened_doc)
            rows.append(self.document(path.name))
        return {"central": str(central), "locals": rows}

    def peer(self, name: str, *args, limit: float = 1800, env: dict | None = None) -> "Drive":
        """Set up a second run with its own Host, and return a Drive that calls it and shares these steps."""
        args = [str(arg) for arg in args]
        if "--host-only" not in args:
            raise Failed(f"peer {name}: a peer is --host-only; one desktop drives one Revit at a time")
        if "--reuse-build" not in args:
            args = [*args, "--reuse-build"]
        self.end_idle_runs()
        peer = copy.copy(self)
        peer.name = f"{self.name}-peer-{name}"
        peer.run = f"{peer.name}-{time.strftime('%m%d-%H%M%S')}"
        peer.root = acceptance.run_dir(peer.run)
        self.peers.append(peer.run)
        peer.record(args, ready=False)
        peer.command(f"setup peer {name}", "python", "tools/acceptance.py", "setup", peer.run, *args, limit=limit, env=env)
        peer.record(args, ready=True)
        return peer

    def teardown(self, run: str | None = None) -> None:
        with self.step(f"teardown {run}" if run else "teardown") as row:
            self.execute(row, ["python", "tools/acceptance.py", "teardown", run or self.run], 900)
            receipt = read_json(acceptance.run_dir(run or self.run) / "ev/teardown.json")
            left = {k: receipt[k] for k in ("hostAlive", "livePids") if receipt[k]}
            if left or not receipt["sourceModelsUnchanged"]:
                raise Failed(f"left behind {left}; source models unchanged: {receipt['sourceModelsUnchanged']}")

    def sdk(self, name: str, *args, refused: str | None = None, limit: float = 600) -> dict:
        """One pe-revit command against this run's session, through acceptance.py's guards. Returns `result`.
        With `refused`, it must be refused with a reason that contains that text, and the whole answer is returned."""
        with self.step(name) as row:
            try:
                result = self.pe_revit(row, *args, limit=limit)
            except Failed as said:
                if refused is None or not said.codes or refused.lower() not in str(said).lower():
                    raise
                self.last, row["refused"] = json.loads(said.output), True
                return self.last
            if refused is not None:
                raise Failed(f"it succeeded, expected a refusal that says {refused!r}", output=text_of(result))
            return result

    def pe_revit(self, row: dict, *args, limit: float = 600) -> dict:
        answer = self.path(row["name"], "")
        self.execute(row, ["python", "tools/acceptance.py", "sdk", self.run, answer.name, *map(str, args)], limit)
        return self.envelope(row, answer.with_name(answer.name + ".json"), f"pe-revit {' '.join(map(str, args))}")

    def envelope(self, row: dict, path: Path, did: str):
        row["evidence"] = str(path)
        try:
            payload = read_json(path)
        except ValueError:
            raise Failed("pe-revit gave no JSON answer", did, path.read_text(errors="replace")) from None
        if isinstance(payload, dict):
            if payload.get("ok") is False or payload.get("verdict") in ("Failed", "Rejected", "Cancelled", "TimedOut"):
                error = payload.get("error") or {}
                code = error.get("code") if isinstance(error, dict) else None
                detail = error.get("message") if isinstance(error, dict) else str(error or payload.get("verdict"))
                codes = (code,) if code else (str(payload.get("verdict")),)
                raise Failed(f"pe-revit failed: {code + ': ' if code else ''}{detail}", did, text_of(payload), codes)
            if "exitCode" in payload and payload.get("exitCode") != 0:
                diagnostics = payload.get("diagnostics") or []
                said = [f"{d.get('code')}: {d.get('detail')}" for d in diagnostics]
                raise Failed(f"pe-revit exit {payload.get('exitCode')}: {'; '.join(said)}", did, text_of(payload),
                             tuple(d.get("code") for d in diagnostics))
            if "result" in payload and isinstance(payload.get("result"), dict):
                self.last = payload["result"]
                return self.last
        self.last = payload
        return self.last

    def test(self, name: str, match: str, year, *args, project="dotnet/Pe.Revit.Tests/Pe.Revit.Tests.csproj",
             limit: float = 900) -> dict:
        """Run Revit tests by whole-name glob. A run where nothing passed is a failure."""
        with self.step(name) as row:
            argv = [*PE_REVIT, "test", "--project", project, "--year", str(year), "--match", match,
                    "--timeout-sec", f"{limit:.0f}", *args, "--json"]
            self.execute(row, argv, limit + 120, codes=range(256))
            result = self.envelope(row, Path(row["evidence"]), subprocess.list2cmdline(argv))
            summary = result.get("testResult") or result.get("summary") or {}
            if summary.get("failed") or not summary.get("passed"):
                raise Failed(f"{match} gave {summary}", output=text_of(result.get("failures") or result))
            return result

    # The run's Host

    @property
    def origin(self) -> str:
        return f"http://127.0.0.1:{acceptance.service(acceptance.load(self.run))['port']}"

    def require_cli(self, name: str, *, timeout: float = 10) -> str:
        """Fail fast before setup/Revit if `name` is missing or blocked on this host."""
        with self.step(f"{name} CLI is runnable"):
            return require_cli(name, timeout=timeout)

    def serve_pages(self) -> None:
        """Make this run's Host serve its pages. A kept Revit stays open; a Host that serves them already is left alone."""
        if not acceptance.load(self.run).get("t3Port"):
            self.command("serve the pages", "python", "tools/acceptance.py", "host", self.run, "--web", "--reuse-build", limit=1200)

    def install_example_pod(self, name: str) -> None:
        """Use the checkout's example Pod in the isolated run home."""
        with self.step(f"put this checkout's {name} Pod in the run's home"):
            state = acceptance.load(self.run)
            if not state["productHomeIsolated"]:
                raise Failed("install_example_pod requires an isolated checkout home")
            pod = Path(state["home"]) / "Pods" / name
            if pod.exists():
                clean.purge(pod)
            examples = acceptance.CHECKOUT / "examples" / "pods"
            shutil.copytree(examples / name, pod, ignore=acceptance.pod_build_skip(examples))

    def request(self, method: str, path: str, body=None, *, doc: dict | None = None, limit: float = 300) -> dict:
        """One Host request as {status, body}. The port, the token and the document header are filled in."""
        try:
            return acceptance.http(acceptance.load(self.run), "cli", method, path,
                                   None if body is None else json.dumps(body).encode(), timeout=limit,
                                   headers={"x-pe-document-key": quote(doc["key"], safe="")} if doc else {})
        except OSError as error:
            log = (self.root / "host.log").read_text(encoding="utf-8", errors="replace")
            raise Failed(f"the Host did not answer: {error}", f"{method} {path}", log) from None

    def http(self, name: str, method: str, path: str, body=None, *, status: int = 200, doc: dict | None = None,
             limit: float = 300):
        """One Host request that must answer `status`. Returns its body."""
        with self.step(name) as row:
            answer = self.request(method, path, body, doc=doc, limit=limit)
            row["evidence"] = str(self.keep(name, {"request": [method, path, body], **answer}))
            if answer["status"] != status:
                raise Failed(f"HTTP {answer['status']}, expected {status}: {reason(answer['body'])}",
                             f"{method} {path} {json.dumps(body)}", text_of(answer["body"]))
            row["refused"] = status >= 400
            self.last = answer["body"]
            return self.last

    def read(self, name: str, op: str, request: dict | None = None, *, doc: dict | None = None, limit: float = 300):
        return self.http(name, "POST", "/call", {"key": op, "request": request or {}}, doc=doc, limit=limit)

    def value(self, name: str, read: str, doc: dict, *, limit: float = 900, **args):
        """What a page shows for one of its reads, asked again when an input changed while it was read."""
        body = {"read": read, "args": {"target": doc["key"], **args}}

        def ask():
            answer = self.request("POST", "/pe/reads/value", body, limit=limit)
            self.keep(name, {"request": body, **answer})
            if answer["status"] == 409 and "read.refresh-needed" in json.dumps(answer["body"]):
                return None
            if answer["status"] != 200:
                raise Failed(f"HTTP {answer['status']}: {reason(answer['body'])}", output=text_of(answer["body"]))
            return answer["body"]
        return self.until(name, ask, limit)["value"]

    def sessions(self) -> list[dict]:
        """Every Revit the Host lists, also one that a person opened."""
        answer = self.request("POST", "/call", {"key": "bridge.sessions.list", "request": {}})
        if answer["status"] != 200:
            raise Failed(f"HTTP {answer['status']} from bridge.sessions.list", output=text_of(answer["body"]))
        return answer["body"]["sessions"]

    def document(self, name: str | None = None, *, limit: float = 120) -> dict:
        """Wait until the Host lists a document open in this run's own Revit, by file name, title or key; by default the first model of setup.
        Two of that name are a failure.
        Returns the Host's row (key, fence, openId, path, title) and `target`. Ask again after a restart."""
        wanted = Path(name or acceptance.load(self.run)["docs"][0]).name.lower()
        names = {wanted, f"{Path(wanted).stem}_detached"}  # Revit's title for a copy opened apart from its central
        listed, why = [], ""

        def find():
            nonlocal why
            sessions = self.sessions()
            listed[:] = [doc["title"] for row in own_sessions(sessions, self.run) for doc in row["openDocuments"] or []]
            found, why = own_document(sessions, self.run, names, (name or "").lower())
            return found

        with self.step(f"document {wanted}") as row:
            found = self.poll(find, limit, lambda: {"wanted": wanted, "listed": listed}, lambda: why)
            row["evidence"] = str(self.keep("document", found))
            self.last = found | {"target": {"kind": "document", "key": found["key"], "fence": found["fence"]}}
            return self.last

    def act(self, name: str, command: str, input: dict, target: dict | None = None, *, refused: str | None = None,
            known: dict[str, str] | None = None, limit: float = 600) -> dict:
        """Send one action and follow it to its end. `target` is a document() row, a raw target, or the Host.
        With `refused`, the action must be refused or fail, and its reason must contain that text. A script may also end incomplete.
        `known` names faults on record, each with the text it fails with: such a failure is listed as open and does not end the drive."""
        with self.step(name) as row:
            admission, receipt = self.follow(command, input, target, limit)
            row["evidence"] = str(self.keep(name, {"admission": admission, "receipt": receipt}))
            state, why = receipt["state"], reason(receipt.get("body", receipt))
            # A script that failed after it committed an edit ends as incomplete.
            ends = ("refused", "failed", "incomplete") if command == "scripting.execute" else ("refused", "failed")
            row["refused"] = refused is not None and state in ends and refused.lower() in why.lower()
            if fault := next((name for name, text in (known or {}).items() if state in ends and text.lower() in why.lower()), None):
                row["known"] = fault
            elif not (row["refused"] or refused is None and state == "succeeded"):
                expected = "expected it to succeed" if refused is None else f"expected a refusal that says {refused!r}"
                raise Failed(f"{command} is still running after {limit:.0f} s" if state == "running"
                             else f"{command} {state}, {expected}: {why}",
                             f"POST /actions {command} {json.dumps(input)}", text_of(receipt))
            self.last = receipt
            return receipt

    def follow(self, command: str, input: dict, target: dict | None = None, limit: float = 600) -> tuple[dict, dict]:
        """Send one action and wait for its end, whatever that is. Returns what was sent and the receipt; `act` is the step."""
        target = (target or {"kind": "host"}).get("target", target or {"kind": "host"})
        admission = {"id": str(uuid.uuid4()), "key": command, "target": target, "input": input}
        answer = self.request("POST", "/actions", admission)
        receipt = answer["body"] if answer["status"] in (200, 202) else {"state": "refused", **answer}
        deadline = time.monotonic() + limit
        while receipt["state"] == "running" and time.monotonic() < deadline:
            receipt = self.request("GET", f"/actions?id={admission['id']}&wait=10000")["body"][0]
            if receipt["state"] == "running":
                self.stop_at_dialog()
        return admission, receipt

    def script(self, name: str, source: str | Path, doc: dict, *, input=None, rollback: bool = False,
               limit: float = 600):
        """Run C# text, or a .cs file given as a Path, in Revit on `doc`. Returns what the script gave to Result(...)."""
        code = source.read_text(encoding="utf-8-sig") if isinstance(source, Path) else source
        file = self.path(name, ".cs", len(self.steps) + 1)
        file.write_text(code, encoding="utf-8")
        receipt = self.act(name, "scripting.execute", {
            "workspaceKey": "default", "scriptContent": code, "sourceName": file.name, "timeoutSeconds": int(limit),
            "rollback": rollback, **({} if input is None else {"input": input})}, doc, limit=limit + 30)
        self.last = receipt["result"].get("data")
        return self.last


if __name__ == "__main__":
    print(__doc__)
