"""drive.py against real processes: it stops at the first failure, says why, and exits 1. No Revit; one real Host."""
import json, os, re, shutil, socket, stat, subprocess, sys, tempfile, threading, time, unittest, unittest.mock, uuid
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

import acceptance
import drive

for name in ("JOB_REVIT_SEAT", "JOB_THREAD", "JOB_ENDS", "JOB_RESULT_FILE"):
    os.environ.pop(name, None)  # these tests may be a queued job themselves
os.environ.setdefault("RestoreConfigFile", "none")  # so a drive under test on Windows does not start itself again
HEAD = "import sys; sys.path.insert(0, 'tools')\nfrom drive import Drive\nwith Drive(sys.argv[1]) as d:\n"


class DriveTest(unittest.TestCase):
    def drive(self, *lines):
        done = subprocess.run([sys.executable, "-c", HEAD + "\n".join("    " + line for line in lines),
                               f"selftest-{uuid.uuid4().hex[:8]}"],
                              cwd=acceptance.CHECKOUT, capture_output=True, text=True, encoding="utf-8", timeout=60)
        root = acceptance.run_dir(re.search(r"DRIVE (\S+)", done.stdout)[1])
        self.addCleanup(shutil.rmtree, root)
        return done, json.loads((root / "ev/verdict.json").read_text(encoding="utf-8"))

    def test_pass(self):
        done, verdict = self.drive("d.command('one', 'python', '-c', 'print(1)')", "d.check('is one', d.steps[0]['exit'] == 0)")
        self.assertEqual((done.returncode, verdict["verdict"], len(verdict["steps"])), (0, "PASS", 2), done.stdout)

    def test_a_job_queue_gets_one_line_per_drive(self):
        with tempfile.TemporaryDirectory() as folder, unittest.mock.patch.dict(os.environ, JOB_RESULT_FILE=str(Path(folder) / "results")) as env:
            self.drive("d.check('good', True)")
            self.drive("d.check('bad', False)")
            passed, failed = map(json.loads, Path(env["JOB_RESULT_FILE"]).read_text(encoding="utf-8").splitlines())
        self.assertEqual((passed["verdict"], passed["steps"][0]["name"], passed["reusedRevit"]), ("PASS", "good", False))
        self.assertEqual((failed["verdict"], failed["steps"][0]["ok"]), ("FAIL", False))
        self.assertIn("step 1 (bad)", failed["failure"])
        for row in (passed, failed):
            self.assertEqual(row["host"], socket.gethostname())
            self.assertEqual(row["checkout"], str(acceptance.CHECKOUT))
            self.assertEqual(row["runDir"], str(acceptance.run_dir(row["run"])))
            self.assertEqual(row["teardown"], "none")

    def test_require_cli_preflights_real_executables_before_setup(self):
        with tempfile.TemporaryDirectory() as folder:
            bin_dir = Path(folder)
            if os.name == "nt":
                good = bin_dir / "good-cli.cmd"
                good.write_text("@echo off\necho 1.2.3\nexit /b 0\n", encoding="utf-8")
                bad = bin_dir / "bad-cli.cmd"
                bad.write_text("@echo off\necho blocked 1>&2\nexit /b 5\n", encoding="utf-8")
            else:
                good = bin_dir / "good-cli"
                good.write_text("#!/bin/sh\necho 1.2.3\n", encoding="utf-8")
                good.chmod(0o755)
                bad = bin_dir / "bad-cli"
                bad.write_text("#!/bin/sh\necho blocked >&2\nexit 5\n", encoding="utf-8")
                bad.chmod(0o755)
                blocked = bin_dir / "blocked-cli"
                blocked.write_text("#!/nonexistent/blocked-by-policy\n", encoding="utf-8")
                blocked.chmod(0o755)
            path = str(bin_dir) + os.pathsep + os.environ.get("PATH", "")
            with unittest.mock.patch.dict(os.environ, PATH=path):
                self.assertEqual(Path(drive.require_cli("good-cli")).resolve(), good.resolve())
                with self.assertRaises(drive.Failed) as missing:
                    drive.require_cli("definitely-missing-cli-xyz")
                self.assertIn("--needs windows", str(missing.exception))
                self.assertIn("not found on PATH", str(missing.exception))
                with self.assertRaises(drive.Failed) as nonzero:
                    drive.require_cli("bad-cli")
                self.assertIn("--needs windows", str(nonzero.exception))
                self.assertIn("exited 5", str(nonzero.exception))
                self.assertIn("blocked", nonzero.exception.output)
                if os.name != "nt":
                    with self.assertRaises(drive.Failed) as denied:
                        drive.require_cli("blocked-cli")
                    self.assertIn("--needs windows", str(denied.exception))
                done, verdict = self.drive("d.require_cli('good-cli')")
                self.assertEqual((done.returncode, verdict["verdict"]), (0, "PASS"), done.stdout)
                done, verdict = self.drive("d.require_cli('bad-cli')", "d.check('never', True)")
                self.assertEqual((done.returncode, [s["name"] for s in verdict["steps"]]), (1, ["bad-cli CLI is runnable"]))
                self.assertIn("--needs windows", verdict["failure"])

    @unittest.skipIf(os.name == "nt", "Windows runs the drive")
    def test_pea_fans_asks_for_windows_on_linux(self):
        given = ["tools/drives/pea-fans.py", "--codex"]
        done = subprocess.run([sys.executable, *given], cwd=acceptance.CHECKOUT, capture_output=True, text=True, timeout=60)
        self.assertEqual((done.returncode, done.stderr), (5, ""), done.stdout)
        self.assertEqual(json.loads(done.stdout.removeprefix("NEEDS ")),
                         {"capability": "windows", "ref": acceptance.git("rev-parse", "HEAD"), "argv": ["python", *given]})

    def test_stops_at_the_first_failure(self):
        for why, line in {
            "exit 3": "d.command('bad', 'python', '-c', 'print(\"last words\"); raise SystemExit(3)')",
            "stopped at its limit of 1 s": "d.command('bad', 'python', '-c', 'import time; print(\"last words\", flush=True); time.sleep(30)', limit=1)",
            "nothing-here is not on PATH": "d.command('bad', 'nothing-here', 'last words')",
            "expected something true": "d.check('bad', 0, 'last words')",
        }.items():
            with self.subTest(why):
                done, verdict = self.drive("d.check('good', True)", line, "d.check('never', True)")
                self.assertEqual((done.returncode, [s["name"] for s in verdict["steps"]]), (1, ["good", "bad"]))
                self.assertIn(f"step 2 (bad): {why}", verdict["failure"])
                self.assertIn("last words", done.stdout)

    def test_long_step_names_that_start_alike_keep_short_files_of_their_own(self):
        done, verdict = self.drive("d.check('a' * 150 + ' first', True, 'one')", "d.check('a' * 150 + ' second', True, 'two')")
        self.assertEqual(done.returncode, 0, done.stdout)
        files = [Path(step["evidence"]) for step in verdict["steps"]]
        self.assertEqual([file.name for file in files], [f"{step}-{'a' * 80}.json" for step in ("01", "02")])
        self.assertEqual([file.read_text(encoding="utf-8") for file in files], ["one", "two"])

    def test_a_fault_between_steps_and_an_empty_drive_fail(self):
        done, verdict = self.drive("d.check('good', True)", "{'key': 1}['documentKey']")
        self.assertEqual((done.returncode, verdict["failure"]), (1, "after step 1 (good): KeyError: 'documentKey'"))
        self.assertEqual(self.drive("pass")[1]["failure"], "no step ran")
        self.assertIn("SystemExit", self.drive("sys.exit(0)")[1]["failure"])

    @unittest.skipIf(os.name == "nt", "Windows runs the drive")
    def test_a_drive_for_one_windows_pc_asks_for_it_elsewhere(self):
        given = ["tools/drives/open-review.py", "--year", "2025", "sandbox-a", "b", "c"]
        done = subprocess.run([sys.executable, *given], cwd=acceptance.CHECKOUT, capture_output=True, text=True, timeout=60)
        self.assertEqual((done.returncode, done.stderr), (5, ""), done.stdout)
        self.assertEqual(json.loads(done.stdout.removeprefix("NEEDS ")),
                         {"capability": "windows", "ref": acceptance.git("rev-parse", "HEAD"), "argv": ["python", *given]})

    def test_asking_a_drive_for_help_is_not_a_failure(self):
        done = subprocess.run([sys.executable, "-c", HEAD + "    import argparse; argparse.ArgumentParser().parse_args()",
                               f"selftest-{uuid.uuid4().hex[:8]}", "--help"],
                              cwd=acceptance.CHECKOUT, capture_output=True, text=True, encoding="utf-8", timeout=60)
        self.addCleanup(shutil.rmtree, acceptance.run_dir(re.search(r"DRIVE (\S+)", done.stdout)[1]), True)
        self.assertEqual((done.returncode, "FAIL" in done.stdout, "usage:" in done.stdout), (0, False, True), done.stdout + done.stderr)

    def test_a_job_that_forbids_breakaway(self):
        # subprocess.Popen answers as Windows does in such a job; JobTest meets the real one.
        refuse = ("import subprocess", "real, subprocess.CREATE_BREAKAWAY_FROM_JOB = subprocess.Popen, 7",
                  "def start(*a, creationflags=0, **k):",
                  "    if creationflags == 7 or always: raise PermissionError(5, 'Access is denied')",
                  "    return real(*a, creationflags=creationflags, **k)")
        call = "d.command('help', 'python', 'tools/acceptance.py', '--help')"
        done, verdict = self.drive("always = False", *refuse, "subprocess.Popen = start", call)
        self.assertEqual((done.returncode, verdict["steps"][-1].get("exit")), (0, 0), done.stdout)
        self.assertIn("Revit will not outlive this shell", done.stdout)
        done, verdict = self.drive("always = True", *refuse, "subprocess.Popen = start", "d.command('other', 'python', '-c', '1')")
        self.assertIn("PermissionError", verdict["failure"])
        self.assertNotIn("outlive", done.stdout)


@unittest.skipUnless(sys.platform == "win32", "Windows jobs")
class JobTest(unittest.TestCase):
    def test_a_real_job_that_forbids_breakaway(self):
        name = f"selftest-{uuid.uuid4().hex[:8]}"
        join = ("import ctypes, sys; from ctypes import wintypes as w; k = ctypes.WinDLL('kernel32'); "
                "k.CreateJobObjectW.restype = k.GetCurrentProcess.restype = w.HANDLE; "
                "k.AssignProcessToJobObject.argtypes = [w.HANDLE, w.HANDLE]; "
                "assert k.AssignProcessToJobObject(k.CreateJobObjectW(None, None), k.GetCurrentProcess())\n")
        done = subprocess.run([sys.executable, "-c", join + HEAD + "    d.command('help', 'python', 'tools/acceptance.py', '--help')", name],
                              cwd=acceptance.CHECKOUT, capture_output=True, text=True, encoding="utf-8", timeout=60)
        self.addCleanup(shutil.rmtree, acceptance.run_dir(re.search(r"DRIVE (\S+)", done.stdout)[1]))
        self.assertEqual(done.returncode, 0, done.stdout + done.stderr)
        self.assertIn("Revit will not outlive this shell", done.stdout)


# Stands in for tools/acceptance.py in a checkout of its own: a real program with real files, and Revit's answers written down.
STAND_IN = """
import json, os, subprocess, sys, time
from pathlib import Path
verb, run, rest = sys.argv[1], sys.argv[2], sys.argv[3:]
root = Path(".artifacts/accept").resolve() / run
with open("calls.txt", "a") as f: f.write(json.dumps([verb, run, *rest]) + "\\n")
def out(name, value): (root / "ev" / name).write_text(json.dumps(value))
if verb == "setup":
    source, only = Path("source.rvt").resolve(), "--host-only" in rest
    host, home = json.loads(Path("host.json").read_text()), root / "home"
    service = home / ".local-state/state/service/host-source-x.json"
    service.parent.mkdir(parents=True)
    service.write_text(json.dumps(host | {"sourceRoot": str(Path.cwd())}))
    service.with_suffix(".context").write_text(run)
    (root / "docs").mkdir()
    head = subprocess.run(["git", "rev-parse", "HEAD"], capture_output=True, text=True).stdout.strip()
    (root / "run.json").write_text(json.dumps({"lane": "dev", "home": str(home), "commit": head, "hostOnly": only, "devYear": "2026",
        "host": {"pid": host["pid"]}, "revitPids": [host["pid"]], "docs": ["A.rvt"],
        "modelCopies": [] if only else [{"source": str(source), "copy": str(root / "docs/A.rvt"), "sourceSha256": ""}]}))
    if Path("slow-setup.txt").exists(): time.sleep(float(Path("slow-setup.txt").read_text() or 90))
elif verb == "teardown":
    time.sleep(1.1)  # run names count seconds, and a real teardown takes several
    dirty = Path("dirty-teardown.txt").exists()
    out("teardown.json", {"hostAlive": dirty, "livePids": [999] if dirty else [], "sourceModelsUnchanged": True})
elif verb == "sdk":
    name, action, code = rest[0], rest[2], Path("refuse.txt").read_text() if Path("refuse.txt").exists() else ""
    if action == "list": answer = {"result": {"documents": [{"openId": "one"}]}}
    elif action == "close" and code: answer = {"exitCode": 1, "diagnostics": [{"code": code, "detail": Path("say.txt").read_text() if Path("say.txt").exists() else "refused"}]}
    elif action == "open": answer = {"result": {"document": {"openId": Path(rest[3]).stem, "centralPath": str(Path(rest[3]).parent / "hub.rvt")}}}
    elif action == "hr": answer = {"result": {"phase": "ready" if "--restart" in rest else "no-change"}}
    else: answer = {"result": {}}
    out(name + ".json", {"exitCode": 0, **answer})
"""


# Who starts a drive: the variables fleet gives its job, and what a refusal calls it. A queued job always has a seat, "none" without a Revit claim.
ONE, TWO = [({"JOB_REVIT_SEAT": "none", "JOB_THREAD": thread}, thread) for thread in ("crusade-1", "crusade-2")]
JOB, BY_HAND = ({"JOB_REVIT_SEAT": "none"}, "a fleet job without a thread"), ({}, "a drive started by hand")


class StandInTest(unittest.TestCase):
    """What drive.py asks of acceptance.py, in order. Whether Revit agrees needs a live run."""

    def setUp(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.checkout = Path(folder.name).resolve()
        for name, text in {"tools/acceptance.py": STAND_IN, "ts/a.ts": "1", "dotnet/Pe.Shared.HostContracts/A.cs": "1",
                           "dotnet/Pe.App/A.cs": "1", "dotnet/Pe.Revit.Tests/A.cs": "1", "tools/drives/a.cs": "1",
                           ".gitignore": ".artifacts\n*.txt\n*.rvt\nhost.json\n"}.items():
            (self.checkout / name).parent.mkdir(parents=True, exist_ok=True)
            (self.checkout / name).write_text(text)
        (self.checkout / "source.rvt").write_bytes("Worksharing: Central\r\nFormat: 2026\r\n".encode("utf-16-le"))
        for args in (["init", "-q"], ["add", "."], ["-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", "t"]):
            subprocess.run(["git", *args], cwd=self.checkout, check=True)
        self.asked = asked = []
        self.refusal = refusal = "The file is a central. " + "x" * 900 + " Use Save As."

        class Host(BaseHTTPRequestHandler):
            def do_POST(self):
                asked.append((self.headers["x-pe-context"], body := json.loads(self.rfile.read(int(self.headers["content-length"])))))
                rows = [{"key": n, "title": n, "path": n, "openId": n, "fence": {}} for n in ("A.rvt", "hub-local-1.rvt", "hub-local-2.rvt")]
                answer = ({"state": "failed", "error": {"code": "no", "message": refusal}} if body["key"] == "refuse"
                          else {"state": "running" if body["key"] == "slow" else "succeeded", "result": {"data": {}}} if self.path == "/actions"
                          else {"sessions": [*strangers, {"sdkSessionId": f"acc-{self.headers['x-pe-context']}", "openDocuments": rows}][:listed[0]]}
                          if body["key"] == "bridge.sessions.list" else {})
                self.send_response(200)
                self.end_headers()
                self.wfile.write(json.dumps(answer).encode())

            def do_GET(self):
                window = {"title": "Duplicate Types", "modal": True, "childTexts": ["Types already exist."], "buttons": [{"name": "OK"}]}
                shown = [window | {"handle": handle} for handle in dialogs[:1]]
                if len(dialogs) > 1:
                    del dialogs[0]
                body = [{"state": "running"}] if self.path.startswith("/actions") else {"result": {"windows": shown}}
                self.send_response(200)
                self.end_headers()
                self.wfile.write(json.dumps(body).encode())

            def log_message(self, *_):
                pass

        self.dialogs = dialogs = []
        self.strangers, self.listed = strangers, listed = [], [9]
        server = ThreadingHTTPServer(("127.0.0.1", 0), Host)
        threading.Thread(target=server.serve_forever, daemon=True).start()
        self.addCleanup(server.server_close)
        self.addCleanup(server.shutdown)
        # This process is alive for the whole test, so it is every run's Host and Revit.
        (self.checkout / "host.json").write_text(json.dumps({"pid": os.getpid(), "port": server.server_port}))

    def start(self, *lines, setup="d.setup('--model', 'source.rvt')", name="x", flags=()):
        head = HEAD.replace("with Drive", f"import acceptance, os; from pathlib import Path; acceptance.CHECKOUT = Path({str(self.checkout)!r})\n"
                            + ("" if os.name == "nt" else "acceptance.processes = lambda: [{'ProcessId': int(p)} for p in os.listdir('/proc') if p.isdigit()]\n")
                            + "with Drive")
        process = subprocess.Popen([sys.executable, "-c", head + "\n".join("    " + line for line in (setup, *lines)), name, *flags],
                                   cwd=acceptance.CHECKOUT, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True, encoding="utf-8")
        self.addCleanup(process.communicate)
        self.addCleanup(process.kill)
        return process

    def drive(self, *lines, **given):
        process = self.start(*lines, **given)
        done = subprocess.CompletedProcess(process.args, None, *process.communicate(timeout=120))
        done.returncode = process.returncode
        log = self.checkout / "calls.txt"
        calls = [json.loads(line) for line in log.read_text().splitlines()]
        log.unlink()
        return done, calls

    def test_a_dialog_ends_every_kind_of_wait_and_the_next_run_sets_up_again(self):
        soon = "import drive; drive.LOOK_EVERY = 0.5"
        for wait in ("d.until('wait', lambda: False, 30)", "d.act('wait', 'slow', {})", "d.command('wait', 'python', '-c', 'import time; time.sleep(30)')"):
            with self.subTest(wait):
                self.dialogs[:] = ["7"]
                done, calls = self.drive(soon, wait)
                self.assertEqual(done.returncode, 1, done.stdout + done.stderr)
                self.assertIn("(wait): Revit is waiting on the dialog 'Duplicate Types', with buttons ['OK']", done.stdout)
                self.assertIn("Types already exist.", done.stdout)
                self.assertIn("session dialogs --id acc-", done.stdout)
        self.assertEqual([c[0] for c in calls], ["teardown", "setup"])
        self.assertIn("setting up again, because its Revit is waiting on the dialog 'Duplicate Types'", done.stdout)
        self.dialogs.clear()

    def test_a_refusal_reaches_the_drive_whole_and_only_its_line_is_cut(self):
        (self.checkout / "refuse.txt").write_text("doc.central")
        (self.checkout / "say.txt").write_text(self.refusal)
        done, _ = self.drive(
            "from drive import Failed",
            "close = ('doc', 'close', '--doc', 'one')",
            "for name, send in {'act': lambda: d.act('act', 'refuse', {}), 'sdk': lambda: d.sdk('sdk', *close)}.items():",
            "    try: send()",
            "    except Failed as no: print('CAUGHT', name, json.dumps([str(no), json.loads(no.output), no.codes]))",
            "d.act('wanted act', 'refuse', {}, refused='Use Save As.')",
            "print('WANTED', json.dumps(d.sdk('wanted sdk', *close, refused='Use Save As.')))",
            "d.sdk('last', *close)", setup="import json; d.setup('--model', 'source.rvt')")
        lines = done.stdout.splitlines()
        caught = {line.split()[1]: json.loads(line.split(" ", 2)[2]) for line in lines if line.startswith("CAUGHT ")}
        self.assertEqual(sorted(caught), ["act", "sdk"], done.stdout + done.stderr)
        for name, (why, answer, codes) in caught.items():
            with self.subTest(name):
                self.assertIn(self.refusal, why)
                self.assertIn(self.refusal, json.dumps(answer))
                self.assertEqual(codes, ["doc.central"] if name == "sdk" else [])
        self.assertIn(self.refusal, next(line for line in lines if line.startswith("WANTED ")))
        self.assertTrue([line for line in lines if re.match(r"REFUSED \(expected\) \d+ wanted (act|sdk) ", line)][1:], done.stdout)
        whys = [line for line in lines if line.startswith("  why: ")]
        self.assertEqual(len(whys), 3)
        self.assertLess(max(map(len, whys)), 700)
        self.assertIn(self.refusal, json.loads(next(self.checkout.glob(".artifacts/accept/*/ev/verdict.json")).read_text(encoding="utf-8"))["failure"])

    def test_only_the_refusal_a_drive_names_reads_as_expected(self):
        (self.checkout / "refuse.txt").write_text("doc.central")
        close = "'doc', 'close', '--doc', 'one'"
        for line, said, verdict in (("d.act('x', 'refuse', {}, refused='is a central')", "REFUSED (expected)", "PASS"),
                                    ("d.act('x', 'refuse', {}, refused='is a local')", "FAIL", "FAIL"),
                                    ("d.act('x', 'other', {}, refused='is a central')", "FAIL", "FAIL"),
                                    (f"d.sdk('x', {close}, refused='doc.central')", "REFUSED (expected)", "PASS"),
                                    (f"d.sdk('x', {close}, refused='doc.local')", "FAIL", "FAIL"),
                                    ("d.sdk('x', 'doc', 'save', refused='doc.central')", "FAIL", "FAIL"),
                                    ("d.act('x', 'refuse', {}, known={'D-1': 'is a central'})", "KNOWN FAULT D-1", "PASS"),
                                    ("d.act('x', 'refuse', {}, known={'D-1': 'is a local'})", "FAIL", "FAIL"),
                                    ("d.act('x', 'other', {}, known={'D-1': 'is a central'})", "PASS", "PASS")):
            with self.subTest(line):
                done, _ = self.drive(line, setup="d.setup('--model', 'source.rvt')", name=f"n{uuid.uuid4().hex[:8]}")
                self.assertRegex(done.stdout, rf"(?m)^{re.escape(said)} \d+ x \d", done.stderr)
                self.assertEqual(done.returncode, verdict == "FAIL", done.stdout)
                run = re.search(r"DRIVE (\S+)", done.stdout)[1]
                kept = json.loads((self.checkout / ".artifacts/accept" / run / "ev/verdict.json").read_text(encoding="utf-8"))
                faults = [row["fault"] for row in kept["knownFaults"]]
                self.assertEqual((kept["verdict"], faults), (verdict, ["D-1"] if said.startswith("KNOWN") else []))
                self.assertEqual("still open: D-1, step" in done.stdout, bool(faults))

    def test_a_model_of_the_same_name_in_a_revit_a_person_opened_is_never_taken(self):
        self.strangers[:] = [{"sdkSessionId": None, "openDocuments": [{"key": "a person's", "title": "A", "path": "C:/work/A.rvt", "openId": "9", "fence": {}}]}]
        for flags in ((), ("--session", "a"), ("--session", "a")):  # the third takes the second's Revit over
            with self.subTest(flags=flags):
                done, _ = self.drive("print('TOOK', d.document()['key'])", flags=flags)
                self.assertIn("TOOK A.rvt", done.stdout, done.stderr)
        self.strangers[:] = [{"sdkSessionId": "acc-ours", "openDocuments": [{"key": f"project:file:c:/{folder}/a.rvt", "title": "A", "path": f"C:/{folder}/A.rvt",
                              "openId": folder, "fence": {}} for folder in ("run", "run/b")]}]
        done, _ = self.drive("import drive; drive.own_sessions = lambda sessions, run: sessions[:1]", "print('BY KEY', d.document('project:file:c:/run/b/A.rvt', limit=5)['openId'])",
                             "d.document('A.rvt', limit=1)", name="z")
        self.assertIn("BY KEY run/b", done.stdout, done.stderr)
        self.assertIn("2 open documents have that name", done.stdout)
        self.strangers[:] = [{"sdkSessionId": None, "openDocuments": [{"key": "a person's", "title": "A", "path": "C:/work/A.rvt", "openId": "9", "fence": {}}]}]
        self.listed[0] = 1
        done, _ = self.drive("d.document(limit=1)", "d.check('never', True)", name="y")
        self.assertEqual(done.returncode, 1, done.stdout)
        self.assertRegex(done.stdout, r"why: .*is not listed.* another session has a document of that name")

    def test_dialogs_that_close_do_not_end_a_wait(self):
        self.dialogs[:] = [str(handle) for handle in range(99)]
        done, _ = self.drive("import drive; drive.LOOK_EVERY = 0.2", "d.command('wait', 'python', '-c', 'import time; time.sleep(2)')")
        self.assertEqual(done.returncode, 0, done.stdout + done.stderr)

    def test_a_refused_close_of_the_active_model_sets_up_again(self):
        self.drive("d.check('bad', False)")
        (self.checkout / "refuse.txt").write_text("doc.no-active-replacement")
        done, calls = self.drive("d.check('good', True)")
        self.assertEqual(done.returncode, 0, done.stdout + done.stderr)
        self.assertEqual([c[0] for c in calls], ["sdk", "sdk", "teardown", "setup", "teardown"])
        self.assertEqual(calls[3][2:], ["--model", "source.rvt"])
        self.assertIn("setting up again, because Revit will not close its active model", done.stdout)

    def test_a_session_is_shared_by_drives_until_more_than_the_model_changes(self):
        shared = {"flags": ("--session", "a")}
        done, calls = self.drive("d.check('good', True)", name="one", **shared)
        self.assertEqual((done.returncode, [c[0] for c in calls]), (0, ["setup"]), done.stdout + done.stderr)
        self.assertIn("the next drive with --session a takes it over", done.stdout)
        (self.checkout / "other.rvt").write_bytes((self.checkout / "source.rvt").read_bytes() + b"other")
        swap = f"d.setup('--model', {str(self.checkout / 'other.rvt') + '=B.rvt'!r})"
        done, calls = self.drive("d.check('bad', False)", name="two", setup=swap, **shared)
        self.assertEqual((done.returncode, {c[0] for c in calls}), (1, {"sdk"}), done.stdout + done.stderr)
        self.assertEqual([Path(c[5]).name for c in calls if c[4] == "open"], ["B.rvt"])
        root = next((self.checkout / ".artifacts/accept").glob("a-*"))
        self.assertEqual((root / "docs/B.rvt").read_bytes(), (self.checkout / "other.rvt").read_bytes())
        self.assertEqual([Path(m["source"]).name for m in json.loads((root / "run.json").read_text())["modelCopies"]], ["source.rvt", "other.rvt"])
        self.assertEqual(sorted(p.name for p in (root / "ev").glob("verdict*")), ["verdict-one.json", "verdict-two.json"])
        done, calls = self.drive("d.check('good', True)", name="three", setup="d.setup('--year', '2025', '--model', 'source.rvt')", **shared)
        self.assertEqual([c[0] for c in calls], ["teardown", "setup"], done.stdout + done.stderr)

    def test_a_drive_that_stops_at_its_swapped_models_does_not_leave_them_to_the_next(self):
        shared, other = {"flags": ("--session", "a")}, self.checkout / "other.rvt"
        other.write_bytes((self.checkout / "source.rvt").read_bytes() + b"other")
        first = f"d.setup('--model', {str(self.checkout / 'source.rvt') + '=A.rvt'!r})"
        self.drive("d.check('good', True)", name="one", setup=first, **shared)
        done, _ = self.drive(f"d.setup('--model', {str(other) + '=A.rvt'!r})", name="two", setup="d.open_model = None", **shared)
        self.assertIn("NoneType", done.stdout)
        done, _ = self.drive("d.check('good', True)", name="one", setup=first, **shared)
        self.assertEqual(done.returncode, 0, done.stdout + done.stderr)
        opened = next((self.checkout / ".artifacts/accept").glob("a-*")) / "docs/A.rvt"
        self.assertEqual(opened.read_bytes(), (self.checkout / "source.rvt").read_bytes())

    def hold_open(self, name, **given):
        """A drive that has set up and stays in its block until `go` exists."""
        up, go = self.checkout / f"{name}-up.txt", self.checkout / "go.txt"
        process = self.start(f"Path({str(up)!r}).touch()", f"d.until('go', Path({str(go)!r}).exists, 90)", name=name, **given)
        return process, up, go

    def wait(self, truth):
        deadline = time.monotonic() + 60
        while not truth():
            self.assertLess(time.monotonic(), deadline, "nothing happened in 60 s")
            time.sleep(0.05)

    def test_of_two_starts_at_once_on_an_idle_session_one_takes_it(self):
        shared = {"flags": ("--session", "a")}
        self.drive("d.check('good', True)", **shared)
        for _ in range(10):
            pair = [self.hold_open(name, **shared) for name in ("one", "two")]
            go = pair[0][2]
            self.wait(lambda: any(p.poll() is not None for p, *_ in pair) or all(up.exists() for _, up, _ in pair))
            go.touch()
            ended = [(p.communicate(timeout=60), p.returncode) for p, *_ in pair]
            self.assertEqual(sorted(code for _, code in ended), [0, 1], ended)
            winner = "one" if ended[0][1] == 0 else "two"
            (_, said), _ = next(end for end in ended if end[1])
            self.assertRegex(said, f"FAIL session a is in use by drive {winner}, process \\d+. Run this command again")
            for file in (go, *(up for _, up, _ in pair)):
                file.unlink(missing_ok=True)
        self.assertEqual(len(list((self.checkout / ".artifacts/accept").iterdir())), 1)

    def test_a_running_session_is_left_alone_and_an_idle_one_is_ended(self):
        shared = {"flags": ("--session", "a")}
        holder, up, go = self.hold_open("one", **shared)
        self.wait(up.exists)
        done, calls = self.drive("d.check('never', True)", name="two", **shared)
        self.assertEqual((done.returncode, [c[0] for c in calls]), (1, ["setup"]), done.stdout + done.stderr)
        self.assertIn("in use by drive one,", done.stderr)
        mine = calls[0][1]
        for name in ("x", "a"):  # a drive that is not in the session but has its name is not in it either
            done, calls = self.drive("d.check('good', True)", name=name)
            self.assertEqual((done.returncode, [c[0] for c in calls]), (0, ["setup", "teardown"]), done.stdout + done.stderr)
            self.assertNotIn(mine, [c[1] for c in calls])
            self.assertIn(f"leaving {mine} alone: session a is in use by drive one,", done.stdout)
        go.touch()
        self.assertEqual((holder.wait(60), holder.poll()), (0, 0))
        done, calls = self.drive("d.check('good', True)")
        self.assertEqual([(c[0], c[1] == mine) for c in calls], [("teardown", True), ("setup", False), ("teardown", False)])

    def owned(self, owner, *lines, revit=True, **given):
        """One drive started by `owner`, given as fleet's variables. The runs' own Revit is this process; process 1 is a Revit that no run
        here started, such as the owner's."""
        setup = f"acceptance.revit_pids = lambda: {[os.getpid(), 1] if revit else [1]}; d.setup('--model', 'source.rvt')"
        with unittest.mock.patch.dict(os.environ, owner):
            process = self.start(*lines, setup=setup, **given)
        said, log = "".join(process.communicate(timeout=120)), self.checkout / "calls.txt"
        calls = [json.loads(line) for line in log.read_text().splitlines()] if log.exists() else []
        log.unlink(missing_ok=True)
        return process.returncode, calls, said

    def leaves_other_owners_alone(self, *kept_and_next):
        for (keeper, whose), (other, _) in ((ONE, TWO), (BY_HAND, TWO), (BY_HAND, JOB)):
            for kept, following in kept_and_next:
                with self.subTest(keeper=whose, other=other, kept=kept, following=following):
                    shutil.rmtree(self.checkout / ".artifacts/accept", ignore_errors=True)
                    code, calls, said = self.owned(keeper, "d.check('bad', False)", **kept)
                    self.assertEqual((code, [c[0] for c in calls]), (1, ["setup"]), said)
                    run = calls[0][1]
                    if kept == following:
                        time.sleep(1.1)  # run names count seconds
                    code, calls, said = self.owned(other, "d.check('never', True)", **following)
                    self.assertEqual((code, calls), (1, []), said)
                    for part in (run, whose, f"python tools/acceptance.py teardown {run}"):
                        self.assertIn(part, said)
                    code, calls, said = self.owned(other, "d.check('good', True)", revit=False, **following)
                    self.assertEqual((code, calls[0][0], run in [c[1] for c in calls]), (0, "setup", False), said)
                    self.assertIn(f"leaving {run} alone", said)

    def test_a_drive_leaves_another_owners_run_alone(self):
        self.leaves_other_owners_alone(({"name": "x"}, {"name": "x"}), ({"name": "x"}, {"name": "y"}))

    def test_a_drive_leaves_another_owners_session_alone(self):
        session = {"flags": ("--session", "a")}
        self.leaves_other_owners_alone((session, session), (session, {"name": "y"}))

    def test_a_drive_takes_over_and_ends_the_runs_of_its_own_owner(self):
        for owner, whose in (ONE, BY_HAND):
            with self.subTest(whose):
                shutil.rmtree(self.checkout / ".artifacts/accept", ignore_errors=True)
                run = self.owned(owner, "d.check('bad', False)", name="x")[1][0][1]
                code, calls, said = self.owned(owner, "d.check('bad', False)", name="x")
                self.assertEqual((code, {c[0] for c in calls}, {c[1] for c in calls}), (1, {"sdk"}, {run}), said)
                code, calls, said = self.owned(owner, "d.check('good', True)", name="y")
                self.assertEqual((code, calls[0], [c[0] for c in calls]), (0, ["teardown", run], ["teardown", "setup", "teardown"]), said)
        code, _, said = self.owned(JOB[0], "d.check('a drive this one starts has its owner', d.owner and os.environ['JOB_THREAD'] == d.owner)")
        self.assertEqual(code, 0, said)

    def test_a_job_without_a_thread_closes_its_revit_so_the_next_job_sets_up(self):
        journal = "j = d.root / 'home/Revit/Journals/journal.0001.txt'; j.parent.mkdir(parents=True); j.write_text('last words')"
        for flags in ((), ("--session", "a"), ("--keep",)):
            for good in (False, True):
                with self.subTest(flags=flags, good=good):
                    shutil.rmtree(self.checkout / ".artifacts/accept", ignore_errors=True)
                    for _ in range(2):
                        code, calls, said = self.owned(JOB[0], journal, f"d.check('it', {good})", flags=flags)
                        self.assertEqual((code, [c[0] for c in calls]), (0 if good else 1, ["setup", "teardown"]), said)
                        self.assertNotIn("LEFT OPEN", said)
                        self.assertEqual(f"CLOSING {calls[0][1]}: fleet did not say which thread" in said, not good or bool(flags), said)
                        kept = self.checkout / ".artifacts/accept" / calls[0][1] / "ev/Revit-journal.0001.txt"
                        self.assertEqual(kept.is_file(), not good)

    def test_a_setup_that_ends_in_time_is_not_cut_off_by_the_end_of_its_job(self):
        (self.checkout / "slow-setup.txt").write_text("8")
        with unittest.mock.patch.dict(os.environ, JOB_REVIT_SEAT="none", JOB_THREAD="crusade-1", JOB_ENDS=str(time.time() + 240 + 4)):
            done, calls = self.drive("print('WENT ON')")
        self.assertEqual((done.returncode, [c[0] for c in calls]), (1, ["setup", "teardown"]), done.stdout + done.stderr)
        self.assertRegex(done.stdout, r"(?m)^PASS 1 setup ")
        self.assertNotIn("LEFT OPEN", done.stdout)

    def test_a_killed_drive_gives_its_session_back(self):
        shared = {"flags": ("--session", "a")}
        holder, up, _ = self.hold_open("one", **shared)
        self.wait(up.exists)
        holder.kill()
        holder.wait(60)
        done, calls = self.drive("d.check('good', True)", name="two", **shared)
        self.assertEqual(done.returncode, 0, done.stdout + done.stderr)
        self.assertEqual([c[0] for c in calls][:2], ["setup", "sdk"])
        self.assertEqual(len({c[1] for c in calls}), 1)

    def test_a_drive_that_waits_for_an_idle_desk_starts_and_stops_with_its_person(self):
        quiet = lambda minutes: f"import drive; drive.seconds_since_input = lambda: {minutes} * 60; d.setup('--model', 'source.rvt')"
        flags = ("--when-idle", "20", "--session", "s")
        done, calls = self.drive("d.check('good', True)", setup=quiet(25), flags=flags)
        self.assertEqual((done.returncode, [c[0] for c in calls]), (0, ["setup"]), done.stdout + done.stderr)
        done, calls = self.drive("d.check('never', True)", setup=quiet(3), flags=flags)
        self.assertEqual((done.returncode, [c[0] for c in calls]), (1, ["teardown"]), done.stdout + done.stderr)
        self.assertIn("the last input was 3.0 minutes ago, so nothing was started", done.stdout)
        for back in ("d.check('never', True)", "d.until('never', lambda: None)"):
            with self.subTest(back):
                done, calls = self.drive("d.check('good', True)", "drive.seconds_since_input = lambda: 0", back, setup=quiet(25), flags=flags)
                self.assertEqual((done.returncode, [c[0] for c in calls]), (1, ["setup", "teardown"]), done.stdout + done.stderr)
                self.assertIn("a person is using this computer again", done.stdout)
                self.assertNotIn("LEFT OPEN", done.stdout)
        done, calls = self.drive("d.check('good', True)", "def unknown(): raise drive.Failed('cannot tell')", "drive.seconds_since_input = unknown",
                                 "d.check('never', True)", setup=quiet(25), flags=flags)
        self.assertEqual((done.returncode, [c[0] for c in calls]), (1, ["setup", "teardown"]), done.stdout + done.stderr)
        self.assertNotIn("LEFT OPEN", done.stdout)
        done, calls = self.drive("j = d.root / 'home/Revit/Journals/journal.0001.txt'", "j.parent.mkdir(parents=True)", "j.write_text('last words')",
                                 "d.check('bad', False)", setup=quiet(25), flags=flags)
        self.assertEqual((done.returncode, [c[0] for c in calls]), (1, ["setup", "teardown"]), done.stdout + done.stderr)
        self.assertNotIn("LEFT OPEN", done.stdout)
        kept = self.checkout / ".artifacts/accept" / calls[0][1] / "ev/Revit-journal.0001.txt"
        self.assertEqual(kept.read_text(), "last words")

    def test_idle_deferral_exits_75_without_writing_job_result_on_queued_jobs(self):
        quiet = "import drive; drive.seconds_since_input = lambda: 3 * 60; d.setup('--model', 'source.rvt')"
        results = self.checkout / "defer-results.jsonl"
        log = self.checkout / "calls.txt"
        with unittest.mock.patch.dict(os.environ, JOB_REVIT_SEAT="1", JOB_THREAD="crusade-1",
                                      JOB_ENDS=str(time.time() + 900), JOB_RESULT_FILE=str(results)):
            process = self.start("d.check('never', True)", setup=quiet, flags=("--when-idle", "20"))
            out = "".join(process.communicate(timeout=60))
        self.assertEqual((process.returncode, log.exists(), results.exists()), (75, False, False), out)
        self.assertIn("DEFER", out)
        self.assertIn("exit 75", out)
        self.assertIn("3.0 minutes ago", out)

        # Standalone local run (JOB_REVIT_SEAT unset) keeps existing exit 1 behavior.
        with unittest.mock.patch.dict(os.environ, JOB_RESULT_FILE=str(results)):
            process = self.start("d.check('never', True)", setup=quiet, flags=("--when-idle", "20"))
            out = "".join(process.communicate(timeout=60))
        self.assertEqual((process.returncode, log.exists(), results.exists()), (1, False, True), out)
        [row] = map(json.loads, results.read_text(encoding="utf-8").splitlines())
        self.assertEqual((row["verdict"], row["teardown"]), ("FAIL", "none"))

    def test_queued_revit_seat_always_tears_down_on_failure_dialog_stop_and_keep(self):
        results = self.checkout / "seat-results.jsonl"
        env = {"JOB_REVIT_SEAT": "1", "JOB_THREAD": "crusade-1", "JOB_ENDS": str(time.time() + 900),
               "JOB_RESULT_FILE": str(results)}
        journal = "j = d.root / 'home/Revit/Journals/journal.0001.txt'; j.parent.mkdir(parents=True); j.write_text('last words')"
        setup = "import drive; drive.LOOK_EVERY = 0.2; drive.desktop_locked = lambda: True; drive.seconds_since_input = lambda: 0; d.setup('--model', 'source.rvt')"
        cases = (
            ("step failure", (journal, "d.check('bad', False)"), (), 1, "FAIL", True),
            ("dialog stop", (journal, "d.until('wait', lambda: False, 30)"), (), 1, "FAIL", True),
            ("pass with --keep", ("d.check('good', True)",), ("--keep",), 0, "PASS", False),
            ("pass with --session", ("d.check('good', True)",), ("--session", "s"), 0, "PASS", False),
        )
        for label, lines, flags, code, verdict, expect_journal in cases:
            with self.subTest(label), unittest.mock.patch.dict(os.environ, env):
                results.unlink(missing_ok=True)
                shutil.rmtree(self.checkout / ".artifacts/accept", ignore_errors=True)
                self.dialogs[:] = ["7"] if label == "dialog stop" else []
                done, calls = self.drive(*lines, setup=setup, flags=flags)
                self.dialogs.clear()
                self.assertEqual((done.returncode, [c[0] for c in calls]), (code, ["setup", "teardown"]), done.stdout + done.stderr)
                self.assertNotIn("LEFT OPEN", done.stdout)
                self.assertIn("CLOSING", done.stdout)
                kept = self.checkout / ".artifacts/accept" / calls[0][1] / "ev/Revit-journal.0001.txt"
                self.assertEqual(kept.is_file(), expect_journal)
                [row] = map(json.loads, results.read_text(encoding="utf-8").splitlines())
                self.assertEqual((row["verdict"], row["teardown"], row["host"], row["checkout"], row["runDir"]),
                                 (verdict, "clean", socket.gethostname(), str(self.checkout),
                                  str(self.checkout / ".artifacts/accept" / calls[0][1])))

    def test_job_result_reports_left_and_failed_teardown_states(self):
        results = self.checkout / "teardown-states.jsonl"
        with unittest.mock.patch.dict(os.environ, JOB_RESULT_FILE=str(results)):
            done, calls = self.drive("d.check('bad', False)")
            self.assertEqual((done.returncode, [c[0] for c in calls]), (1, ["setup"]), done.stdout + done.stderr)
            [left_row] = map(json.loads, results.read_text(encoding="utf-8").splitlines())
            self.assertEqual((left_row["verdict"], left_row["teardown"]), ("FAIL", "left"))
            results.unlink()
            shutil.rmtree(self.checkout / ".artifacts/accept", ignore_errors=True)
            (self.checkout / "dirty-teardown.txt").touch()
            try:
                done, calls = self.drive("d.check('good', True)")
            finally:
                (self.checkout / "dirty-teardown.txt").unlink(missing_ok=True)
            self.assertEqual((done.returncode, [c[0] for c in calls]), (1, ["setup", "teardown"]), done.stdout + done.stderr)
            [failed_row] = map(json.loads, results.read_text(encoding="utf-8").splitlines())
            self.assertEqual((failed_row["verdict"], failed_row["teardown"]), ("FAIL", "failed"))

    def test_typescript_edit_on_web_run_tears_down_revit_before_rebuilding_web(self):
        self.drive("d.check('bad', False)", setup="d.setup('--web', '--model', 'source.rvt')")
        run_json = next((self.checkout / ".artifacts/accept").glob("x-*/run.json"))
        run_json.write_text(json.dumps(json.loads(run_json.read_text()) | {"web": True}))
        (self.checkout / "ts/a.ts").write_text("edited-web", encoding="utf-8")
        done, calls = self.drive("d.check('good', True)", setup="d.setup('--web', '--model', 'source.rvt')")
        self.assertEqual((done.returncode, [c[0] for c in calls]), (0, ["teardown", "setup", "teardown"]), done.stdout + done.stderr)
        self.assertIn("rebuilding the web app needs Revit closed first", done.stdout)

    def test_a_queued_revit_job_without_the_idle_flag_leaves_a_person_alone(self):
        ago = lambda minutes: f"import drive; drive.seconds_since_input = lambda: {minutes} * 60; drive.desktop_locked = lambda: False"
        unknown = "import drive\n    def unknown(): raise drive.Failed('cannot tell')\n    drive.seconds_since_input = unknown"
        log = self.checkout / "calls.txt"
        for name, seat, input, flags, code, says in (
            ("input just now", "1", ago(3), (), 1, "so nothing was started. On a PC that a person also uses, queue the job with --when-idle 20"),
            ("input just now, then locked", "1", ago(3) + "; drive.desktop_locked = lambda: True", (), 0, "PASS"),
            ("input long ago", "1", ago(25), (), 0, "PASS"),
            ("input unreadable", "1", unknown, (), 0, "starting without knowing whether a person is here: cannot tell"),
            ("flag present", "1", ago(3), ("--when-idle", "2"), 0, "the last input was 3.0 minutes ago\n"),
            ("a job without a Revit seat", "none", ago(3), (), 0, "PASS"),
            ("not a queued job", None, ago(3), (), 0, "PASS"),
        ):
            with self.subTest(name), unittest.mock.patch.dict(os.environ, {"JOB_REVIT_SEAT": seat, "JOB_ENDS": str(time.time() + 900)} if seat else {}):
                process = self.start("d.check('good', True)", setup=input + "\n    d.setup('--model', 'source.rvt')", flags=flags)
                out = "".join(process.communicate(timeout=120))
                self.assertEqual((process.returncode, log.exists()), (code, code == 0), out)
                self.assertIn(says, out)
                self.assertEqual("without knowing" in out, name == "input unreadable")
                log.unlink(missing_ok=True)

    def test_a_drive_closes_its_revit_before_fleet_ends_its_job(self):
        sleep = [sys.executable, "-c", "import time; time.sleep(90)"]
        waits = {"a program of the drive's own": f"import subprocess; subprocess.Popen({sleep!r}, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL).stdout.read()",
                 "a step's program": f"d.command('wait', *{sleep!r})", "a step": "with d.step('wait'): __import__('time').sleep(90)", "the setup": None}
        results = self.checkout / "results.txt"
        for name, line in waits.items():
            for flags in ((), ("--session", "a"), ("--keep",)):
                with self.subTest(name, flags=flags), unittest.mock.patch.dict(os.environ, JOB_REVIT_SEAT="none", JOB_THREAD="crusade-1", JOB_ENDS=str(time.time() + 240 + 4),
                                                                                        JOB_RESULT_FILE=str(results)):
                    results.unlink(missing_ok=True)
                    shutil.rmtree(self.checkout / ".artifacts/accept", ignore_errors=True)
                    (self.checkout / "slow-setup.txt").touch() if line is None else (self.checkout / "slow-setup.txt").unlink(missing_ok=True)
                    began = time.monotonic()
                    done, calls = self.drive(line or "d.check('never', True)", "d.check('never', True)", flags=flags,
                                             setup="import drive; drive.TO_LAUNCH = 2; d.setup('--model', 'source.rvt')")
                    self.assertLess(time.monotonic() - began, 30)
                    self.assertEqual((done.returncode, [c[0] for c in calls]), (1, ["setup", "teardown"]), done.stdout + done.stderr)
                    self.assertNotIn("LEFT OPEN", done.stdout)
                    verdict = json.loads(next(self.checkout.glob(".artifacts/accept/*/ev/verdict*.json")).read_text(encoding="utf-8"))
                    self.assertEqual(verdict["verdict"], "FAIL")
                    self.assertIn("fleet ends this job in 4 minutes", verdict["failure"])
                    self.assertRegex(done.stdout, rf"(?m)^FAIL {calls[0][1]}: \d+ steps", done.stderr)
                    [row] = map(json.loads, results.read_text(encoding="utf-8").splitlines())
                    self.assertEqual((row["verdict"], row["failure"]), ("FAIL", verdict["failure"]))

    def test_a_job_with_a_revit_seat_says_when_it_ends(self):
        for given, code in (({}, 1), ({"JOB_ENDS": str(time.time() + 900)}, 0)):
            with self.subTest(given), unittest.mock.patch.dict(os.environ, given, JOB_REVIT_SEAT="1"):
                process = self.start("d.check('good', True)", setup="import drive; drive.desktop_locked = lambda: True; drive.seconds_since_input = lambda: 0; "
                                                                    "d.setup('--model', 'source.rvt')")
                said, log = "".join(process.communicate(timeout=60)), self.checkout / "calls.txt"
                self.assertEqual((process.returncode, log.exists()), (code, code == 0), said)
                self.assertEqual("fleet did not say when it ends this job" in said, code == 1, said)

    def test_any_other_refused_close_fails(self):
        self.drive("d.check('bad', False)")
        (self.checkout / "refuse.txt").write_text("doc.busy")
        done, calls = self.drive("d.check('never', True)")
        self.assertEqual((done.returncode, [c[0] for c in calls]), (1, ["sdk", "sdk"]))
        self.assertIn("step 2 (close model 1): pe-revit exit 1: doc.busy", done.stdout)

    def test_typescript_restarts_the_host_and_contracts_set_up_again(self):
        self.drive("d.check('bad', False)")
        (self.checkout / "ts/a.ts").write_text("2 ”", encoding="utf-8")
        for expected in (["host", "sdk"], ["sdk", "sdk"]):  # one restart per edit
            done, calls = self.drive("d.check('bad', False)")
            self.assertEqual([c[0] for c in calls][:2], expected, done.stdout + done.stderr)
            self.assertNotIn("setup", [c[0] for c in calls])
        (self.checkout / "dotnet/Pe.Shared.HostContracts/A.cs").write_text("2")
        self.assertEqual([c[0] for c in self.drive("d.check('good', True)")[1]], ["teardown", "setup", "teardown"])

    def test_only_csharp_that_revit_loads_restarts_it(self):
        self.drive("d.check('bad', False)")
        for file, restarts in {"tools/drives/a.cs": False, "dotnet/Pe.Revit.Tests/A.cs": False, "dotnet/Pe.App/A.cs": True}.items():
            (self.checkout / file).write_text("2")
            done, calls = self.drive("d.check('bad', False)")
            self.assertEqual(any("--restart" in c for c in calls), restarts, file + done.stdout + done.stderr)

    def test_snapshot_reuse_skips_hr_without_csharp_edits_and_restarts_when_edited(self):
        shared = {"flags": ("--session", "a")}
        self.drive("d.check('good', True)", **shared)
        run_json = next((self.checkout / ".artifacts/accept").glob("a-*/run.json"))
        run_json.write_text(json.dumps(json.loads(run_json.read_text()) | {"snapshot": True}))
        done, calls = self.drive("d.check('good', True)", **shared)
        self.assertEqual(done.returncode, 0, done.stdout + done.stderr)
        self.assertFalse(any(c[0] == "sdk" and "hr" in c for c in calls), calls)
        (self.checkout / "dotnet/Pe.App/A.cs").write_text("2")
        done, calls = self.drive("d.check('good', True)", **shared)
        self.assertEqual(done.returncode, 0, done.stdout + done.stderr)
        hr_calls = [c for c in calls if c[0] == "sdk" and "hr" in c]
        self.assertEqual(len(hr_calls), 1, calls)
        self.assertIn("--restart", hr_calls[0])

    def test_anything_else_the_revit_build_reads_sets_up_again(self):
        def edit(name, content):
            path = self.checkout / name
            path.parent.mkdir(parents=True, exist_ok=True)
            path.write_bytes(content)

        inputs = ("Directory.Build.props", "global.json", ".config/dotnet-tools.json", "dotnet/Pe.App/Pe.App.csproj", "dotnet/Pe.App/puck.rfa")
        for name in inputs:
            edit(name, b"\0one")
        subprocess.run(["git", "add", "."], cwd=self.checkout, check=True)
        subprocess.run(["git", "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", "inputs"], cwd=self.checkout, check=True)
        shared = {"flags": ("--session", "a")}
        self.drive("d.check('good', True)", **shared)
        for name in (*inputs, "dotnet/Pe.App/2026/new.rfa", "dotnet/Pe.App/2026/new.rfa"):
            with self.subTest(name):
                edit(name, uuid.uuid4().bytes + b"\0")
                done, calls = self.drive("d.check('good', True)", **shared)
                self.assertEqual((done.returncode, [c[0] for c in calls]), (0, ["teardown", "setup"]), done.stdout + done.stderr)
        for name in ("dotnet/AGENTS.md", "dotnet/Pe.Revit.Tests/Pe.Revit.Tests.csproj", "docs/a.json"):
            with self.subTest(name):
                edit(name, b"two")
                self.assertNotIn("setup", [c[0] for c in self.drive("d.check('good', True)", **shared)[1]])

    def test_a_pass_on_a_reused_revit_says_so(self):
        for flags, how in ((("--session", "a"), ", without --session."), (("--keep",), ", after that teardown.")):
            with self.subTest(flags):
                self.assertNotIn("reused an open", self.drive("d.check('good', True)", flags=flags)[0].stdout)
                self.assertIn(f"This pass reused an open Revit. Run it once more before landing{how}",
                              self.drive("d.check('good', True)", flags=flags)[0].stdout)
                self.assertNotIn("reused an open", self.drive("d.check('bad', False)", flags=flags)[0].stdout)

    def test_a_peer_has_its_own_host_and_ends_with_the_drive(self):
        lines = ("b = d.peer('b', '--host-only')", "d.read('mine', 'x')", "b.read('theirs', 'x')", "d.check('last', {})")
        for good in (False, True):
            self.asked.clear()
            done, calls = self.drive(*(line.format(good) for line in lines))
            self.assertEqual(done.returncode, int(not good), done.stdout + done.stderr)
            peer = next(c[1] for c in calls if c[0] == "setup" and c[1].startswith("x-peer-b-"))
            self.assertIn(["teardown", peer], calls)
            mine, theirs = [who for who, _ in self.asked]
            self.assertEqual((mine != theirs, theirs), (True, peer))
            self.assertEqual("LEFT OPEN" in done.stdout, not good)

    def test_a_central_is_a_copy_and_its_locals_are_attached(self):
        before = (self.checkout / "source.rvt").read_bytes()
        done, calls = self.drive("hub = d.central('hub')", "d.check('two', [r['key'] for r in hub['locals']] == ['hub-local-1.rvt', 'hub-local-2.rvt'], hub)")
        self.assertEqual(done.returncode, 0, done.stdout + done.stderr)
        sdk = [c[3:] for c in calls if c[0] == "sdk"]
        self.assertEqual([(c[1], Path(c[2]).name, "--detach" in c) for c in sdk if c[1] == "open"],
                         [("open", "hub-start.rvt", True), ("open", "hub-local-1.rvt", False), ("open", "hub-local-2.rvt", False)])
        self.assertEqual([c[1] for c in sdk], ["open", "save", "open", "open"])
        self.assertNotIn(str(self.checkout / "source.rvt"), [word for c in sdk for word in c])
        self.assertEqual((self.checkout / "source.rvt").read_bytes(), before)
        done, _ = self.drive("d.central('elsewhere')")
        self.assertIn("belongs to this run's central): expected something true", done.stdout)



@unittest.skipUnless(sys.platform == "win32", "acceptance setup needs Windows")
class LeftOpenTest(unittest.TestCase):
    def test_a_failure_leaves_the_run_open_and_the_same_drive_picks_it_up(self):
        name = f"selftest-{uuid.uuid4().hex[:8]}"

        def drive(*lines, drive=name):
            done = subprocess.run([sys.executable, "-c", HEAD + "\n".join("    " + line for line in ("d.setup('--host-only')", *lines)), drive],
                                  cwd=acceptance.CHECKOUT, capture_output=True, text=True, encoding="utf-8", timeout=600)
            run = re.findall(rf"(?:PASS|FAIL) ({drive}-\S+):", done.stdout)[-1]
            self.addCleanup(shutil.rmtree, acceptance.run_dir(run), ignore_errors=True)
            self.addCleanup(subprocess.run, [sys.executable, "tools/acceptance.py", "teardown", run], cwd=acceptance.CHECKOUT, capture_output=True)
            return run, done, acceptance.pid_alive(acceptance.load(run)["host"]["pid"])

        first, done, alive = drive("d.check('bad', False)")
        self.assertEqual((done.returncode, alive), (1, True), done.stdout + done.stderr)
        self.assertIn(f"LEFT OPEN {first}", done.stdout)
        again, done, alive = drive("{}['typo']")
        self.assertEqual((again, done.returncode, alive), (first, 1, True), done.stdout + done.stderr)
        fixed, done, alive = drive("d.check('good', True)")
        self.assertEqual((fixed, done.returncode, alive), (first, 0, False), done.stdout + done.stderr)
        self.assertIn("reused an open Revit", done.stdout)

        abandoned, done, alive = drive("d.check('bad', False)")
        self.assertTrue(alive and abandoned != first, done.stdout)
        _, done, _ = drive("d.check('good', True)", drive=f"other-{name}")
        self.assertIn(f"teardown {abandoned}", done.stdout)
        self.assertFalse(acceptance.pid_alive(acceptance.load(abandoned)["host"]["pid"]))


class OwnDocumentTest(unittest.TestCase):
    """Rows as `bridge.sessions.list` answers them (ts/apps/host/src/local-ops.ts)."""

    def session(self, id, pid, *paths):
        return {"connected": True, "sessionId": f"revit-{pid}", "sdkSessionId": id, "processId": pid, "revitVersion": "2026", "openDocumentCount": len(paths),
                "openDocuments": [{"key": f"{pid}:{path}", "title": Path(path).stem, "path": path, "openId": str(pid), "fence": {}, "isActive": True} for path in paths]}

    def test_the_choice(self):
        ours, renamed = self.session("acc-X-1225-101500", 200, "C:/run/A.rvt"), self.session("acc-x-1225-101500", 300, "C:/run/A.rvt")
        person, attached = self.session(None, 100, "C:/work/A.rvt"), self.session("acc-x-1225-101501", 101, "C:/other/A.rvt")
        empty, silent = self.session("acc-x-1225-101500", 200), self.session("acc-x-1225-101500", 200) | {"openDocuments": None}
        two = self.session("acc-x-1225-101500", 200, "C:/run/A.rvt", "C:/run/b/A.rvt")
        detached = self.session("acc-x-1225-101500", 200, "C:/run/A.rvt", "A_detached")
        nameless = {key: value for key, value in person.items() if key != "sdkSessionId"}
        for name, sessions, pid, says in (
            ("ours alone", [ours], 200, ""),
            ("a person's first", [person, attached, ours], 200, ""),
            ("after a restart", [person, renamed], 300, ""),
            ("two of that name in ours", [two], None, "2 open documents have that name, ask for one by its key: 200:C:/run/A.rvt (C:/run/A.rvt), 200:C:/run/b/A.rvt (C:/run/b/A.rvt)"),
            ("one and its detached copy", [detached], None, "2 open documents have that name"),
            ("ours has nothing open", [person, empty], None, "another session has a document of that name"),
            ("ours does not say", [silent], None, "has no such document open"),
            ("ours is not listed", [person, attached], None, "is not listed, so nothing was taken; another session has a document of that name"),
            ("a row without the field", [nameless], None, "is not listed, so nothing was taken; another session has a document of that name"),
            ("no session at all", [], None, "is not listed, so nothing was taken"),
        ):
            with self.subTest(name):
                found, why = drive.own_document(sessions, "x-1225-101500", {"a.rvt", "a_detached"})
                self.assertEqual(found and found["openId"], pid and str(pid))
                self.assertIn(says, why)
                self.assertEqual("another session" in why, "another session" in says)


class ModelYearTest(unittest.TestCase):
    def test_a_model_from_another_year_is_refused(self):
        with tempfile.TemporaryDirectory() as folder:
            model = Path(folder) / "m.rvt"
            model.write_bytes(b"\0" * 3_000_001 + "Worksharing: Central\r\nFormat: 2026\r\n".encode("utf-16-le"))
            self.assertEqual(acceptance.detach(model), ["--detach"])
            acceptance.refuse_model_year([(model, "m.rvt")], "2026")
            with self.assertRaisesRegex(SystemExit, "saved in Revit 2026, and this setup starts Revit 2025"):
                acceptance.refuse_model_year([(model, "m.rvt")], "2025")


if __name__ == "__main__":
    unittest.main()
