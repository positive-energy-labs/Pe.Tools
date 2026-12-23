"""The one way to write a live drive: named steps that stop at the first failure and leave a verdict.

    import sys; sys.path.insert(0, "tools")
    from drive import Drive

    with Drive("rooms") as d:                                          the run name gets the time added
        d.setup("--web", "--year", "2025", "--all-addins", "--model", MODEL)      acceptance.py setup
        doc = d.document()                                             wait until the Host lists the model
        roster = d.read("roster", "rooms.roster", doc=doc)             one Host read
        d.act("preview", "rooms.draw.preview", {"work": work}, doc)    one action, followed to its end
        made = d.script("make-duct", 'Result(new { n = 1 });', doc)    C# in Revit; returns the Result(...) value
        d.check("one duct", made["n"] == 1, made)
        d.command("page", "node", "page.ts", d.origin, limit=300)      any program, output kept
        d.test("lifecycle", "*LifecycleTests*", 2025)                  pe-revit test that must run and pass something

Every step takes a name first and a time limit in seconds (`limit`). Drive prints PASS or FAIL per step and
stops at the first FAIL with what it did, why it failed, the end of the output and the evidence path.
Leaving the block writes ev/verdict.json and exits 1 unless all passed. A pass tears down the run it set up.
Evidence is .artifacts/accept/<run>/ev, one numbered file per step. Do not catch a step's failure.
To prove a refusal, say what it must mention: d.act(..., refused="unsaved") or d.http(..., status=409).
A failure after setup leaves Revit open. Fix it and run the same command again: that hot reloads your C# (or restarts
Revit when it must), reopens a clean model copy and runs the steps from the top. When the setup arguments or the Host
changed, it tears down and sets up again by itself. Starting any other drive closes what a failed one left open.
A pass on a reused Revit says so: run the drive once more before landing. `--keep` leaves Revit open after a pass too.
Commit the drive and send its path to the desk: Windows refuses a command line that carries the script's text.
A command over its limit is stopped; programs it started can go on until the job ends, since the SDK owns Revit.
"""

import json, re, shutil, subprocess, sys, time, traceback, uuid
from contextlib import contextmanager
from pathlib import Path
from urllib.parse import quote

import acceptance

PE_REVIT = ["dotnet", "tool", "run", "pe-revit", "--"]


class Failed(Exception):
    """A step's failure: why, what it was doing, and the text to show."""

    def __init__(self, why: str, did: str = "", output: str = ""):
        super().__init__(why)
        self.did, self.output = did, output


def text_of(value) -> str:
    return value if isinstance(value, str) else json.dumps(value, indent=2, default=str)


def tail(text: str, lines: int = 25) -> str:
    return "\n".join("    " + line[:300] for line in text.strip().splitlines()[-lines:])


def reason(body) -> str:
    """The Host's own words for a refusal or a failure."""
    error = body.get("error") if isinstance(body, dict) else None
    return f"{error.get('code')}: {error.get('message')}" if isinstance(error, dict) else str(error or text_of(body))


def read_json(path: Path):
    return json.loads(path.read_text(encoding="utf-8-sig"))


class Drive:
    def __init__(self, name: str):
        sys.stdout.reconfigure(encoding="utf-8", errors="replace")
        self.name = name
        self.keep_open = "--keep" in sys.argv
        if self.keep_open:
            sys.argv.remove("--keep")
        self.steps: list[dict] = []
        self.last = None

    def use(self, run: str) -> None:
        self.run, self.root = run, acceptance.run_dir(run)
        self.evidence = self.root / "ev"
        self.evidence.mkdir(parents=True, exist_ok=True)

    def left_open(self) -> list[str]:
        """Runs in this checkout that were set up and never torn down, and whose drive has ended. Newest last."""
        records = [f for f in (acceptance.CHECKOUT / ".artifacts/accept").glob("*/ev/open.json")
                   if (f.parents[1] / "run.json").is_file() and not (f.parent / "teardown.json").is_file()
                   and not acceptance.pid_alive(read_json(f)["driver"])]
        return [f.parents[1].name for f in sorted(records, key=lambda f: f.stat().st_mtime)]

    def opened(self) -> dict:
        record = self.evidence / "open.json"
        return read_json(record) if record.is_file() else {}

    def record(self, args: list[str], ready: bool) -> None:
        (self.evidence / "open.json").write_text(json.dumps(
            {"drive": self.name, "args": args, "ready": ready, "driver": acceptance.os.getpid()}), encoding="utf-8")

    def __enter__(self):
        mine = [run for run in self.left_open() if read_json(acceptance.run_dir(run) / "ev/open.json")["drive"] == self.name]
        self.reused = bool(mine)
        self.tag = f"{time.strftime('%H%M%S')}-" if mine else ""
        self.use(mine[-1] if mine else f"{self.name}-{time.strftime('%m%d-%H%M%S')}")
        if mine:
            before = self.opened()
            self.record(before["args"], before["ready"])  # this process drives it now, so no other drive may close it
        self.commit = acceptance.git("rev-parse", "HEAD")
        self.edited = acceptance.git("status", "--porcelain").splitlines()
        print(f"DRIVE {self.run} at {self.commit[:9]}{' with local edits' if self.edited else ''}", flush=True)
        return self

    def __exit__(self, kind, error, trace):
        failure = None
        if error is None and not self.steps:
            failure = "no step ran"
        elif error is not None:
            failure = str(error) if isinstance(error, Failed) else self.between_steps(error, trace)
        left = self.opened().get("ready") and (failure or self.keep_open)
        if left:
            print(f"LEFT OPEN {self.run}: fix it and run the same command again. To stop here instead: "
                  f"python tools/acceptance.py teardown {self.run}", flush=True)
        elif (self.root / "run.json").is_file():
            try:
                self.teardown()
            except Failed as stuck:
                failure = f"{failure}; then teardown: {stuck}" if failure else f"teardown: {stuck}"
        verdict = "FAIL" if failure else "PASS"
        self.keep("verdict", {"verdict": verdict, "failure": failure, "run": self.run, "commit": self.commit, "reused": self.reused,
                              "edited": self.edited, "steps": self.steps}, numbered=False)
        seconds = sum(step["seconds"] for step in self.steps)
        print(f"{verdict} {self.run}: {len(self.steps)} steps, {seconds:.0f} s, {self.evidence}"
              + (f"\n  {failure}" if failure else "")
              + ("\n  This pass reused an open Revit. Run it once more before landing." if self.reused and not failure and not left
                 else ""), flush=True)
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

    @contextmanager
    def step(self, name: str):
        """Time, number and print one step. Any error inside it is that step's failure and ends the drive."""
        row = {"step": len(self.steps) + 1, "name": name, "ok": False, "evidence": None}
        self.steps.append(row)
        began = time.monotonic()
        try:
            yield row
            row["ok"] = True
        except Exception as error:
            shown = error if isinstance(error, Failed) else Failed(f"{type(error).__name__}: {error}")
            row["failure"] = str(shown)
            raise Failed(f"step {row['step']} ({name}): {shown}") from None
        finally:
            row["seconds"] = round(time.monotonic() - began, 1)
            print(f"{'PASS' if row['ok'] else 'FAIL'} {row['step']} {name} {row['seconds']} s", flush=True)
            if "failure" in row:
                print(f"  why: {shown}" + (f"\n  did: {shown.did[:600]}" if shown.did else "")
                      + (f"\n  evidence: {row['evidence']}" if row["evidence"] else "")
                      + (f"\n  output ends:\n{tail(shown.output)}" if shown.output.strip() else ""), flush=True)

    def path(self, name: str, suffix: str, step: int | None = None) -> Path:
        return self.evidence / f"{self.tag}{step or len(self.steps):02d}-{re.sub(r'[^A-Za-z0-9.-]+', '-', name)}{suffix}"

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

    def poll(self, probe, limit: float, showing=lambda: ""):
        deadline = time.monotonic() + limit
        while not (value := probe()):
            if time.monotonic() > deadline:
                raise Failed(f"still {value!r} after {limit:.0f} s", output=text_of(showing()))
            time.sleep(0.5)
        return value

    # Programs

    def command(self, name: str, *argv, limit: float = 600, cwd=None, env: dict | None = None, codes=(0,)) -> str:
        """Run a program with the run's environment and return its stdout. `env` adds variables; `codes` are fine exits."""
        with self.step(name) as row:
            return self.execute(row, [str(a) for a in argv], limit, cwd, env, codes)

    def execute(self, row: dict, argv: list[str], limit: float, cwd=None, env=None, codes=(0,)) -> str:
        out, err = self.path(row["name"], ".out"), self.path(row["name"], ".err")
        did = subprocess.list2cmdline(argv)
        variables = self.environment() | (env or {})
        program = sys.executable if argv[0] in ("python", "python3") else shutil.which(argv[0], path=variables.get("PATH"))
        if not program:
            raise Failed(f"{argv[0]} is not on PATH", did)
        row.update(evidence=str(out), argv=argv)
        said = lambda: "\n".join(p.read_text(encoding="utf-8", errors="replace") for p in (out, err))
        with out.open("wb") as stdout, err.open("wb") as stderr:
            try:
                # A remote job ends everything it started, and a run left open needs its Host, seat and reloader next time.
                outlive = getattr(subprocess, "CREATE_BREAKAWAY_FROM_JOB", 0) if "tools/acceptance.py" in argv else 0
                code = subprocess.run([program, *argv[1:]], creationflags=outlive, cwd=cwd or acceptance.CHECKOUT, env=variables, timeout=limit,
                                      stdin=subprocess.DEVNULL, stdout=stdout, stderr=stderr).returncode
            except subprocess.TimeoutExpired:
                raise Failed(f"stopped at its limit of {limit:.0f} s", did, said()) from None
        row["exit"] = code
        if code not in codes:
            raise Failed(f"exit {code}", did, said())
        return out.read_text(encoding="utf-8-sig", errors="replace")

    def environment(self) -> dict:
        state = acceptance.load(self.run) if (self.root / "run.json").is_file() else {"lane": "dev", "home": None}
        return acceptance.env(state) if state["home"] else dict(acceptance.os.environ)

    def setup(self, *args, limit: float = 1800) -> None:
        args = [str(arg) for arg in args]
        if self.reused:
            why = self.unusable(args)
            if not why:
                return self.reload()
            print(f"  setting up again, because {why}", flush=True)
            self.teardown()
            self.reused, self.tag = False, ""
            self.use(f"{self.name}-{time.strftime('%m%d-%H%M%S')}")
        for run in self.left_open():
            self.teardown(run)
        self.record(args, ready=False)
        self.command("setup", "python", "tools/acceptance.py", "setup", self.run, *args, limit=limit)
        self.record(args, ready=True)

    def unusable(self, args: list[str]) -> str | None:
        before = self.opened()
        if not before["ready"]:
            return "the last setup did not finish"
        if before["args"] != args:
            return "the setup arguments changed"
        state = acceptance.load(self.run)
        if not acceptance.pid_alive(state["host"]["pid"]):
            return "its Host has ended"
        if not state.get("hostOnly") and not any(map(acceptance.pid_alive, state.get("revitPids", []))):
            return "its Revit has ended"
        # Neither a reload nor a Revit restart updates the Host or its operation catalog.
        changed = acceptance.git("diff", "--name-only", state["commit"], "--", "ts", "dotnet/Pe.Shared.HostContracts",
                                 ":!ts/tests", ":!ts/products/**/journeys/**").splitlines()
        return f"the Host's code changed ({changed[0]})" if changed else None

    def reload(self) -> None:
        """Bring an open Revit to this checkout's C# with clean model copies."""
        state, session = acceptance.load(self.run), f"acc-{self.run}"
        if state.get("hostOnly"):
            return
        # Close first: a restart reopens every model by itself, without the options the drive opened it with.
        for number, doc in enumerate(self.sdk("list models", "doc", "list", "--id", session)["documents"], 1):
            self.sdk(f"close model {number}", "doc", "close", "--id", session, "--doc", doc["openId"], "--unsaved", "discard")
        # A static field added by hot reload keeps its empty value, and the SDK still reports success (2026-12-23).
        edits = acceptance.git("diff", "-U0", state["commit"], "--", "*.cs")
        statics = "\n".join(line for line in edits.splitlines()
                            if re.match(r"\+.*\bstatic\b[^(]*=(?!>)", line))
        seen = self.root / "statics.txt"
        loaded = self.root / "loaded.diff"
        restart = statics != (seen.read_text(encoding="utf-8") if seen.exists() else "")
        edited = edits != (loaded.read_text(encoding="utf-8") if loaded.exists() else "")
        with self.step("restart Revit for a static field" if restart else "hot reload") as row:
            answer = self.path("hot-reload", "")
            sdk = ["python", "tools/acceptance.py", "sdk", self.run, answer.name, "session", "hr", "--id", session]
            receipt = answer.with_name(answer.name + ".json")
            self.execute(row, [*sdk, *(["--restart"] if restart else [])], 600)
            try:
                answered = self.envelope(row, receipt, "pe-revit session hr")
                # The SDK called a checkout moved to another commit "identical source" and Revit kept the old code (2026-12-23).
                if edited and not restart and answered.get("phase") == "no-change":
                    raise Failed("the SDK saw no change, but the C# differs from what this Revit loaded")
            except Failed as refused:
                receipt.replace(answer.with_name(answer.name + "-refused.json"))
                print(f"  cannot hot reload, so restarting Revit: {str(refused)[:300]}", flush=True)
                row["name"] = "restart Revit"
                self.execute(row, [*sdk, "--restart"], 600)
                self.envelope(row, receipt, "pe-revit session hr --restart")
            seen.write_text(statics, encoding="utf-8")
            loaded.write_text(edits, encoding="utf-8")
        for number, model in enumerate(state["modelCopies"], 1):
            shutil.copyfile(model["source"], model["copy"])
            self.sdk(f"open model {number}", "doc", "open", model["copy"], "--id", session, "--year", state["devYear"],
                     "--links", "allow", *acceptance.detach(model["copy"]), "--window", "headless")

    def teardown(self, run: str | None = None) -> None:
        with self.step(f"teardown {run}" if run else "teardown") as row:
            self.execute(row, ["python", "tools/acceptance.py", "teardown", run or self.run], 900)
            receipt = read_json(acceptance.run_dir(run or self.run) / "ev/teardown.json")
            left = {k: receipt[k] for k in ("hostAlive", "livePids", "newRevit") if receipt[k]}
            if left or not receipt["sourceModelsUnchanged"]:
                raise Failed(f"left behind {left}; source models unchanged: {receipt['sourceModelsUnchanged']}")

    def sdk(self, name: str, *args, limit: float = 600) -> dict:
        """One pe-revit command against this run's session, through acceptance.py's guards. Returns `result`."""
        with self.step(name) as row:
            answer = self.path(name, "")
            self.execute(row, ["python", "tools/acceptance.py", "sdk", self.run, answer.name, *map(str, args)], limit)
            return self.envelope(row, answer.with_name(answer.name + ".json"), f"pe-revit {' '.join(map(str, args))}")

    def envelope(self, row: dict, path: Path, did: str) -> dict:
        row["evidence"] = str(path)
        try:
            envelope = read_json(path)
        except ValueError:
            raise Failed("pe-revit gave no JSON answer", did, path.read_text(errors="replace")) from None
        if envelope.get("exitCode") != 0:
            said = [f"{d.get('code')}: {d.get('detail')}" for d in envelope.get("diagnostics") or []]
            raise Failed(f"pe-revit exit {envelope.get('exitCode')}: {'; '.join(said)[:600]}", did, text_of(envelope))
        self.last = envelope.get("result") or {}
        return self.last

    def test(self, name: str, match: str, year, *args, project="dotnet/Pe.Revit.Tests/Pe.Revit.Tests.csproj",
             limit: float = 900) -> dict:
        """Run Revit tests by whole-name glob. A run where nothing passed is a failure."""
        with self.step(name) as row:
            argv = [*PE_REVIT, "test", "--project", project, "--year", str(year), "--match", match,
                    "--deadline", f"{limit:.0f}s", *args, "--json"]
            self.execute(row, argv, limit + 120, codes=range(256))
            result = self.envelope(row, Path(row["evidence"]), subprocess.list2cmdline(argv))
            summary = result.get("summary") or {}
            if summary.get("failed") or not summary.get("passed"):
                raise Failed(f"{match} gave {summary}", output=text_of(result.get("failures") or result))
            return result

    # The run's Host

    @property
    def origin(self) -> str:
        return f"http://127.0.0.1:{acceptance.service(acceptance.load(self.run))['port']}"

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
                raise Failed(f"HTTP {answer['status']}, expected {status}: {reason(answer['body'])[:400]}",
                             f"{method} {path} {json.dumps(body)}", text_of(answer["body"]))
            self.last = answer["body"]
            return self.last

    def read(self, name: str, op: str, request: dict | None = None, *, doc: dict | None = None, limit: float = 300):
        return self.http(name, "POST", "/call", {"key": op, "request": request or {}}, doc=doc, limit=limit)

    def document(self, name: str | None = None, *, limit: float = 120) -> dict:
        """Wait until the Host lists an open document, by file name, title or key; by default the first model of setup.
        Returns the Host's row (key, fence, openId, path, title) and `target`. Ask again after a restart."""
        wanted = Path(name or acceptance.load(self.run)["docs"][0]).name.lower()
        names = {wanted, f"{Path(wanted).stem}_detached"}  # Revit's title for a copy opened apart from its central
        listed: list[dict] = []

        def find():
            answer = self.request("POST", "/call", {"key": "bridge.sessions.list", "request": {}})
            if answer["status"] != 200:
                raise Failed(f"HTTP {answer['status']} from bridge.sessions.list", output=text_of(answer["body"]))
            listed[:] = [doc for session in answer["body"]["sessions"] for doc in session["openDocuments"]]
            return next((doc for doc in listed if names & {
                doc["title"].lower(), doc["key"].lower(), Path(doc["path"] or "").name.lower()}), None)

        with self.step(f"document {wanted}") as row:
            found = self.poll(find, limit, lambda: {"wanted": wanted, "listed": [doc["title"] for doc in listed]})
            row["evidence"] = str(self.keep("document", found))
            self.last = found | {"target": {"kind": "document", "key": found["key"], "fence": found["fence"]}}
            return self.last

    def act(self, name: str, command: str, input: dict, target: dict | None = None, *, refused: str | None = None,
            limit: float = 600) -> dict:
        """Send one action and follow it to its end. `target` is a document() row, a raw target, or the Host.
        With `refused`, the action must be refused or fail, and its reason must contain that text."""
        with self.step(name) as row:
            target = (target or {"kind": "host"}).get("target", target or {"kind": "host"})
            admission = {"id": str(uuid.uuid4()), "key": command, "target": target, "input": input}
            answer = self.request("POST", "/actions", admission)
            receipt = answer["body"] if answer["status"] in (200, 202) else {"state": "refused", **answer}
            deadline = time.monotonic() + limit
            while receipt["state"] == "running" and time.monotonic() < deadline:
                receipt = self.request("GET", f"/actions?id={admission['id']}&wait=10000")["body"][0]
            row["evidence"] = str(self.keep(name, {"admission": admission, "receipt": receipt}))
            state, why = receipt["state"], reason(receipt.get("body", receipt))[:400]
            stopped = refused is not None and state in ("refused", "failed") and refused.lower() in why.lower()
            if not (stopped or refused is None and state == "succeeded"):
                expected = "expected it to succeed" if refused is None else f"expected a refusal that says {refused!r}"
                raise Failed(f"{command} is still running after {limit:.0f} s" if state == "running"
                             else f"{command} {state}, {expected}: {why}",
                             f"POST /actions {command} {json.dumps(input)}", text_of(receipt))
            self.last = receipt
            return receipt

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
