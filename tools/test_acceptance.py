"""Plain-assert checks for the setup logic in acceptance.py: python tools/test_acceptance.py. No Revit, no host."""

import hashlib, json, os, shutil, subprocess, sys, tempfile
import unittest
from datetime import datetime
from pathlib import Path
from unittest.mock import patch
from uuid import uuid4

sys.path.insert(0, str(Path(__file__).resolve().parent))
import acceptance as a
import acceptance_seat as seat


def test_help(tmp: Path) -> None:
    script = Path(a.__file__).resolve()
    for args in (["--help"], ["-h"], ["setup", "--help"], ["setup", "-h"]):
        result = subprocess.run([sys.executable, str(script), *args], cwd=tmp,
                                capture_output=True, text=True, timeout=5)
        assert result.returncode == 0 and "Native acceptance harness" in result.stdout, result
    prior, calls = a.sdk, []
    try:
        a.sdk = lambda *args: calls.append(args)
        a.main(["sdk", "run", "guide", "session", "--help"])
        assert calls == [("run", "guide", ["session", "--help"])], calls
    finally:
        a.sdk = prior


def touch(path: Path) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text("x")


def test_pod_build_skip(tmp: Path) -> None:
    pods = tmp / "Pods"
    for rel in ("default/src/a.cs", "default/output/big.dll", "default/obj/o.txt", "default/src/bin/b.dll",
                "default/src/output/keep.txt", "other/Pod.json"):
        touch(pods / rel)
    shutil.copytree(pods, tmp / "copy", ignore=a.pod_build_skip(pods))
    kept = sorted(p.relative_to(tmp / "copy").as_posix() for p in (tmp / "copy").rglob("*") if p.is_file())
    # output is skipped only directly under a pod; a nested output folder is source and stays.
    assert kept == ["default/src/a.cs", "default/src/output/keep.txt", "other/Pod.json"], kept


def test_pick_models(tmp: Path) -> None:
    fixture = tmp / "fixture.rvt"
    assert a.pick_models(["--model", "x.rvt=B.rvt"], fixture) == [["x.rvt", "B.rvt"]]  # flag wins, no disk look
    try:
        a.pick_models([], fixture)
        raise AssertionError("expected refusal")
    except SystemExit as e:
        assert "--model" in str(e) and str(fixture) in str(e) and "\n" not in str(e), e
    touch(fixture)
    assert a.pick_models([], fixture) == [[str(fixture), "A.rvt"]]


def test_copy_hashed(tmp: Path) -> None:
    for size in (0, 1, 1 << 20, (5 << 19) + 1):  # empty, tiny, exactly one chunk, a bit over two
        source = tmp / f"s{size}.bin"
        source.write_bytes(os.urandom(size))
        target = tmp / f"t{size}.bin"
        expected = hashlib.sha256(source.read_bytes()).hexdigest()
        assert a.copy_hashed(source, target) == expected
        assert target.read_bytes() == source.read_bytes()
        assert a.sha256_file(target) == expected
        assert target.stat().st_mtime_ns == source.stat().st_mtime_ns  # copy2's metadata survives


def test_isolated_home(tmp: Path) -> None:
    """Stop setup at its first custody save, before it can launch any process."""
    checkout = tmp / "checkout"
    (checkout / ".git").mkdir(parents=True)
    model = tmp / "model.rvt"
    touch(model)
    owner = tmp / "owner"
    owner.mkdir()
    names = ("CHECKOUT", "owner_home", "main_checkout", "save", "git", "processes", "owner_files")
    prior = {name: getattr(a, name) for name in names}
    captured = {}
    class Saved(Exception): pass
    def save(_, state):
        captured.update(state)
        raise Saved()
    a.CHECKOUT = checkout
    a.owner_home = lambda: owner
    a.main_checkout = lambda: checkout
    a.save = save
    a.git = lambda *_: "test-head"
    a.processes = lambda: []
    a.owner_files = lambda _: {}
    try:
        try:
            with patch.object(a.subprocess, "run", return_value=subprocess.CompletedProcess([], 0)):
                a.setup("isolated", ["--model", str(model)])
            raise AssertionError("setup did not save custody")
        except Saved:
            pass
        home = Path(captured["home"])
        assert home.is_dir() and home.name == "Pe.Tools", home
        assert home.parent.name.startswith("pe-accept-"), home
        assert home.parent.parent.resolve() == Path(tempfile.gettempdir()).resolve(), home
        assert not any((p / ".git").exists() for p in (home, *home.parents)), home
        evidence = checkout / ".artifacts" / "accept" / "isolated"
        assert Path(captured["ownerBefore"]).parent == evidence
        assert Path(captured["docs"][0]).parent == evidence / "docs"
    finally:
        for name, value in prior.items(): setattr(a, name, value)
        if captured: shutil.rmtree(Path(captured["home"]).parent)


def test_host_wait(tmp: Path) -> None:
    """A python sleeper stands in for the host launcher; a hand-written service file stands in for the host."""
    run, home = "t", tmp / "home"
    real_run_dir = a.run_dir
    a.run_dir = lambda r: tmp / "run"
    (tmp / "run").mkdir()
    state = {"home": str(home), "lane": "dev", "web": False, "sessions": [], "docs": ["d.rvt"], "host": None}
    service_file = home / ".local-state" / "state" / "service" / "host-source-t.json"
    sleeper = subprocess.Popen([sys.executable, "-c", "import time; time.sleep(120)"])
    real_pid_alive, a.pid_alive = a.pid_alive, lambda pid: pid == sleeper.pid and sleeper.poll() is None
    resumed = []
    a.dev_session = lambda r, s, args: resumed.append(s["host"])
    def no_launch(*_, **__): raise AssertionError("a second host was launched")
    real_env, a.env = a.env, no_launch  # env() feeds only the host launch and the sdk calls
    try:
        # 1. timeout while the launcher lives: exits, but the launcher is already recorded.
        try:
            a.adopt_host(run, state, sleeper.pid, lambda: sleeper.poll() is None, patience=1)
            raise AssertionError("expected exit")
        except SystemExit as e:
            assert "still booting" in str(e) and "setup t" in str(e), e
        assert a.load(run)["host"] == {"launcher": sleeper.pid}
        # 2. the host appears; a second setup call adopts it without launching anything.
        service_file.parent.mkdir(parents=True)
        service_file.write_text(json.dumps({"port": 1234, "pid": 4321, "sourceRoot": str(a.CHECKOUT)}))
        a.setup(run, [])
        assert a.load(run)["host"]["pid"] == 4321 and a.load(run)["host"]["launcher"] == sleeper.pid
        assert resumed and resumed[0]["port"] == 1234
        # 3. a launcher that died with no service file is reported, not adopted.
        service_file.unlink()
        assert a.pid_alive(sleeper.pid)  # the liveness probe a resumed call uses
        sleeper.kill(); sleeper.wait()
        assert not a.pid_alive(sleeper.pid)
        try:
            a.adopt_host(run, state, sleeper.pid, lambda: sleeper.poll() is None, patience=1)
            raise AssertionError("expected exit")
        except SystemExit as e:
            assert "exited without a service file" in str(e), e
    finally:
        a.run_dir = real_run_dir
        a.env = real_env
        a.pid_alive = real_pid_alive
        sleeper.kill()


def test_teardown_home(tmp: Path) -> None:
    names = ("run_dir", "load", "service", "census", "processes", "git", "log")
    prior = {name: getattr(a, name) for name in names}
    keep = os.environ.get("PE_ACCEPT_KEEP_HOME")
    try:
        a.run_dir = lambda run: tmp / run
        a.git = lambda *_, **__: ""
        for retained in (False, True):
            for failed in (False, True):
                with tempfile.TemporaryDirectory(prefix="pe-accept-") as directory:
                    home = Path(directory) / "Pe.Tools"
                    home.mkdir()
                    a.load = lambda _: {"home": str(home), "lane": "dev", "sessions": [], "revitBefore": []}
                    a.service = lambda _: None
                    def census(*_):
                        if failed: raise RuntimeError("census failed")
                    a.census = census
                    a.processes = lambda: []
                    a.log = lambda *_: None
                    if retained: os.environ["PE_ACCEPT_KEEP_HOME"] = "1"
                    else: os.environ.pop("PE_ACCEPT_KEEP_HOME", None)
                    try:
                        a.teardown(f"cleanup-{retained}-{failed}")
                        assert not failed
                    except RuntimeError:
                        assert failed
                    assert home.exists() == retained, (retained, failed)
    finally:
        for name, value in prior.items(): setattr(a, name, value)
        if keep is None: os.environ.pop("PE_ACCEPT_KEEP_HOME", None)
        else: os.environ["PE_ACCEPT_KEEP_HOME"] = keep


def no_runtime(*args, **kwargs):
    raise AssertionError(f"unexpected runtime/discovery: {args}")


real_popen = subprocess.Popen
def fixture_process(argv, *args, **kwargs):
    if (argv != [sys.executable, "-c", "import time; time.sleep(120)"]
            and not (argv[0] == sys.executable and argv[1] == str(Path(a.__file__).resolve())
                     and argv[-1] in ("-h", "--help"))):
        no_runtime(argv)
    return real_popen(argv, *args, **kwargs)


with tempfile.TemporaryDirectory() as t, \
        patch.object(a.subprocess, "Popen", side_effect=fixture_process), \
        patch.object(a, "require_setup_admission"), \
        patch.object(a, "owner_home", return_value=Path(t)), \
        patch.object(a, "listeners", return_value=[]), \
        patch.multiple(a, sdk=no_runtime, dev_session=no_runtime, setup_installed=no_runtime,
                       installed_identity=no_runtime, processes=no_runtime, revit_pids=no_runtime):
    for test in (test_help, test_pod_build_skip, test_pick_models, test_copy_hashed, test_isolated_home, test_host_wait, test_teardown_home):
        test(Path(tempfile.mkdtemp(dir=t)))
print("ok")


class CustodyTests(unittest.TestCase):
    def setUp(self):
        temporary = tempfile.TemporaryDirectory()
        self.addCleanup(temporary.cleanup)
        self.root = Path(temporary.name)
        self.ev = self.root / "ev"
        self.ev.mkdir()
        patcher = patch.object(a, "run_dir", return_value=self.root)
        patcher.start()
        self.addCleanup(patcher.stop)

    def test_commands_append_with_output_and_exit_status(self):
        a.save("drive", {"checkout": str(self.root), "home": str(self.root)})
        sdk = ["dotnet", "tool", "run", "pe-revit", "--", "version", "--json"]
        driver = ["driver.exe", "argument with spaces"]

        def execute(argv, **kwargs):
            if argv == sdk:
                return subprocess.CompletedProcess(argv, 2, b'{"exitCode":2}', b"error")
            self.assertEqual(argv, driver)
            self.assertEqual(kwargs["env"]["PE_TOOLS_PRODUCT_HOME"], str(self.root))
            return subprocess.CompletedProcess(argv, 7)

        with patch.object(a.subprocess, "run", side_effect=execute), patch.object(a, "setup"):
            a.main(["setup", "drive"])
            a.main(["sdk", "drive", "version", "version"])
            with self.assertRaises(SystemExit) as exited:
                a.main(["run", "drive", "--", *driver])
        self.assertEqual(exited.exception.code, 7)
        records = [json.loads(line) for line in (self.ev / "commands.jsonl").read_text().splitlines()]
        by_argv = {tuple(row["argv"]): row for row in records}
        self.assertIn("setup", records[0]["argv"])
        self.assertEqual(by_argv[tuple(sdk)]["exitCode"], 2)
        self.assertEqual(Path(by_argv[tuple(sdk)]["output"]), self.ev / "version.json")
        self.assertEqual((self.ev / "version.json").read_bytes(), b'{"exitCode":2}')
        self.assertEqual(by_argv[tuple(driver)]["exitCode"], 7)
        self.assertIsNone(by_argv[tuple(driver)]["output"])
        for row in records:
            self.assertTrue(Path(row["cwd"]).is_absolute())
            self.assertLessEqual(datetime.fromisoformat(row["start"]), datetime.fromisoformat(row["end"]))

    def test_teardown_records_observed_stops_and_post_cleanup_residue(self):
        with tempfile.TemporaryDirectory(prefix="pe-accept-") as directory:
            home = Path(directory) / "Pe.Tools"
            home.mkdir()
            a.save("drive", {"checkout": str(self.root), "home": str(home), "lane": "dev",
                            "sessions": ["clean"], "revitPids": [20], "revitBefore": [10],
                            "host": {"pid": 22, "port": 3456}, "web": "http://127.0.0.1:4567"})
            process = {"pid": 20, "processStartUtc": "2026-12-04T12:00:00.0000000Z"}
            descriptor = str(self.ev / "owned-descriptor.json")
            owned = {"id": "clean", "case": "controlled-active", "process": process,
                     "receipt": {"receiptPath": descriptor}}
            journal = a.launch_record("drive")
            journal.parent.mkdir()
            seat.publish(journal, {"owned": [{"id": "clean", **process, "receiptPath": descriptor}]})
            for custody, pid in (("owned", 23), ("attached", 10)):
                browser = home / ".local-state" / "state" / "browser" / custody / "session.json"
                browser.parent.mkdir(parents=True)
                browser.write_text(json.dumps({"info": {"custody": custody, "pid": pid},
                                               "controlPort": 5680 if custody == "owned" else 9999}))
            sockets = [{"pid": 21, "port": 5000}, {"pid": 23, "port": 5001},
                       {"pid": 24, "port": 3456}, {"pid": 25, "port": 4567},
                       {"pid": 26, "port": 5680}, {"pid": 10, "port": 9999}]

            def execute(argv, **kwargs):
                self.assertEqual(Path(kwargs["cwd"]), self.root)
                if argv[0] == "git":
                    self.assertEqual(argv, ["git", "status", "--porcelain"])
                    self.assertFalse(home.exists())
                    return subprocess.CompletedProcess(argv, 0, " M changed.txt\n?? new.txt\n", "")
                self.assertEqual(argv[:5], ["dotnet", "tool", "run", "pe-revit", "--"])
                if argv[6] == "list":
                    self.assertIn(argv[5:], [
                        ["session", "list", "--all", "--json"],
                        ["session", "list", "--id", "clean", "--json"],
                    ])
                    result = {"sessions": [owned]}
                else:
                    self.assertEqual(argv[5:], ["session", "stop", "--id", "clean", "--unsaved", "discard",
                                                "--expect-session", descriptor, "--json"])
                    result = {"id": "clean", "phase": "stopped"}
                return subprocess.CompletedProcess(argv, 0, json.dumps({"exitCode": 0, "result": result}).encode(), b"")

            with patch.object(a, "census"), \
                    patch.object(a, "service", return_value=None), patch.object(a, "log"), \
                    patch.object(a, "revit_identities", side_effect=[[process], []]), \
                    patch.object(a, "processes", return_value=[{"ProcessId": i} for i in (10, 21, 23, 24, 25, 26)]), \
                    patch.object(a, "listeners", return_value=sockets), \
                    patch.dict(os.environ, {"PE_ACCEPT_KEEP_HOME": "0"}), \
                    patch.object(a.subprocess, "run", side_effect=execute), patch("builtins.print"):
                a.main(["teardown", "drive"])
        receipt = json.loads((self.ev / "teardown.json").read_text())
        self.assertEqual(receipt["sessionsStopped"], ["clean"])
        self.assertEqual(receipt["livePids"], [23])
        self.assertEqual(receipt["listeners"], sockets[1:-1])
        self.assertEqual(receipt["gitStatus"], " M changed.txt\n?? new.txt")
        self.assertFalse(receipt["privateHomeExists"])

    def test_setup_snapshots_owner_and_guard_refuses_before_effect(self):
        owner = [{"ProcessId": 10, "Name": "Revit.exe"}, {"ProcessId": 11, "Name": "Pe.Host.exe"}]
        sockets = [{"pid": 11, "port": 5432}]
        checkout = self.root / "checkout"
        with patch.object(a, "run_dir", return_value=checkout / "drive"), \
                patch.object(a, "require_setup_admission"), patch.object(a, "git", return_value="head"), \
                patch.object(a, "processes", return_value=owner), \
                patch.object(a, "listeners", return_value=sockets), \
                patch.object(a.subprocess, "run", return_value=subprocess.CompletedProcess([], 0)), \
                patch.object(a.subprocess, "Popen", side_effect=Acquired):
            with self.assertRaises(Acquired):
                a.setup("drive", ["--host-only"])
            state = a.load("drive")
        self.addCleanup(shutil.rmtree, Path(state["home"]).parent)
        a.save("drive", state)

        def execute(argv, **kwargs):
            answer = {"exitCode": 0, "result": {"sessions": []}}
            if argv[-5:-2] == ["session", "list", "--id"]:
                self.assertEqual(argv[-2], "mine")
                answer["result"]["sessions"] = [{"id": "mine", "process": {"pid": 10}}]
            else:
                self.assertEqual(argv[-5:], ["session", "stop", "--pid", "12", "--json"])
            return subprocess.CompletedProcess(argv, 0, json.dumps(answer).encode(), b"")

        with patch.object(a.subprocess, "run", side_effect=execute) as command, \
                patch.object(a, "service", return_value={"pid": 99, "port": 5432}), \
                patch.object(a.urllib.request, "build_opener", side_effect=no_runtime), patch("builtins.print"):
            with self.assertRaisesRegex(SystemExit, r"owner.*10"):
                a.sdk("drive", "stop", ["stop", "--pid", "10"])
            with self.assertRaisesRegex(SystemExit, r"owner.*10"):
                a.sdk("drive", "hr", ["session", "hr", "--id", "mine", "--restart"])
            with self.assertRaisesRegex(SystemExit, r"owner.*Revit"):
                a.sdk("drive", "implicit", ["doc", "open", "model.rvt"])
            with self.assertRaisesRegex(SystemExit, r"owner.*5432"):
                a.http(state, "anon", "POST", "/admin/shutdown")
            self.assertEqual(command.call_count, 1)
            self.assertTrue(a.sdk_ok(a.sdk("drive", "allowed", ["session", "stop", "--pid", "12"])))
        self.assertEqual(state["processesBefore"], owner)
        self.assertEqual(state["listenersBefore"], sockets)


@unittest.skipUnless(os.name == "nt", "The SDK seat mutex is a Windows object")
class SeatLaunchTests(unittest.TestCase):
    def setUp(self):
        temporary = tempfile.TemporaryDirectory(prefix="pe-accept-seat-")
        self.addCleanup(temporary.cleanup)
        self.root = Path(temporary.name)
        self.record = self.root / "holder.json"
        self.run_root = self.root / "drive"
        (self.run_root / "ev").mkdir(parents=True)
        for patcher in (
            patch.object(seat, "desktop_target", return_value=(seat.PREFIX + f"Probe.{uuid4()}", self.record)),
            patch.object(seat, "WAIT_MS", 250),
            patch.object(a, "run_dir", return_value=self.run_root),
        ):
            patcher.start()
            self.addCleanup(patcher.stop)
        self.addCleanup(seat.release, self.run_root)
        a.save("drive", {"checkout": str(self.root), "home": str(self.root), "sessions": ["mine"]})
        self.start = ["session", "start", "--id", "mine", "--year", "2026"]
        self.revit = {"pid": 101, "processStartUtc": "2026-12-04T12:15:30.1234567Z"}
        self.session = {"case": "controlled-active", "id": "Mine", "year": 2026, "process": self.revit,
                        "receipt": {"receiptPath": str(self.root / "descriptor.json")}}

    def test_launch_refuses_while_a_private_holder_owns_the_seat(self):
        other = self.root / "other"
        seat.reserve(other, "other")
        self.addCleanup(seat.release, other)
        holder = seat.read(self.record)
        self.assertNotEqual(holder["pid"], os.getpid())
        with patch.object(a.subprocess, "run", return_value=subprocess.CompletedProcess([], 0, b"{}", b"")) as launch:
            for args in (self.start, ["--json", *self.start], ["session", "--json", *self.start[1:]]):
                with self.subTest(args=args), self.assertRaisesRegex(SystemExit, f"Holder PID {holder['pid']}"):
                    a.sdk("drive", "start", args)
            launch.assert_not_called()
        self.assertEqual(seat.read(self.record), holder)

    def record_owned_launch(self, year="2026"):
        def launch(argv, **kwargs):
            if year == "2026":
                holder = seat.read(self.record)
                self.assertEqual(holder["runId"], "drive")
                self.assertEqual(holder["test"], "Pe.Tools acceptance")
            else:
                self.assertFalse(self.record.exists(), "An older start must not take the Revit 2026 seat")
            self.assertEqual(argv.count("--json"), 1)
            answer = {"exitCode": 0, "effect": {"name": "session.start", "state": "effect-observed"},
                      "result": {"phase": "ready", "session": self.session}}
            return subprocess.CompletedProcess(argv, 0, json.dumps(answer).encode(), b"")

        with (patch.object(a.subprocess, "run", side_effect=launch) as run,
              patch.object(a, "revit_identities", return_value=[])):
            self.assertEqual(a.sdk("drive", "start", ["--json", *self.start[:-1], year])["exitCode"], 0)
            run.assert_called_once()
        self.assertEqual(self.record.exists(), year == "2026")

    def test_older_start_records_a_fenced_generation_without_taking_the_seat(self):
        self.record_owned_launch("2025")
        self.assertEqual(seat.read(a.launch_record("drive"))["owned"][0]["receiptPath"],
                         self.session["receipt"]["receiptPath"])

    def test_implicit_document_launch_is_refused_before_dispatch(self):
        with patch.object(a.subprocess, "run") as command:
            for args in (["--json", "open", "copy.rvt", "--year", "2026"],
                         ["doc", "open", "copy.rvt", "--year", "2026", "--start"]):
                with self.subTest(args=args), self.assertRaisesRegex(SystemExit, "explicit session start"):
                    a.sdk("drive", "open", args)
            command.assert_not_called()
        self.assertFalse(self.record.exists())
        self.assertFalse(a.launch_record("drive").exists())

    def test_teardown_stops_only_the_owned_generation_and_ignores_unrelated_revit(self):
        self.record_owned_launch()
        unrelated = {"case": "observed-active", "year": 2025, "process": {
            "pid": 202, "processStartUtc": "2026-12-04T12:17:37.0000000Z"}}

        def stop_or_list(_run, label, args):
            self.assertTrue(self.record.exists(), "Teardown must keep the seat while verifying the stop")
            if args[1] == "stop":
                self.assertEqual(args, ["session", "stop", "--id", "Mine", "--unsaved", "discard",
                                        "--expect-session", self.session["receipt"]["receiptPath"]])
                return {"exitCode": 0, "result": {"phase": "stopped", "id": "mine"}}
            self.assertEqual(args, ["session", "list", "--all"])
            owned = self.session if label == "seat-before-stop-census" else {**self.session, "case": "stopped-receipt"}
            return {"exitCode": 0, "result": {"sessions": [owned, unrelated],
                                             "processReadErrors": [{"candidatePid": 202}]}}

        with (patch.object(a, "sdk", side_effect=stop_or_list), patch.object(a, "service", return_value=None),
              patch.object(a, "revit_identities", side_effect=[[self.revit], []]) as processes,
              patch.object(a, "census"), patch.object(a, "clean_home") as clean, patch.object(a, "teardown_receipt")):
            a.teardown("drive")
            clean.assert_called_once()
            self.assertTrue(all(call.args == ({101},) for call in processes.call_args_list))
        self.assertFalse(self.record.exists())

    def test_owned_process_without_a_session_row_keeps_the_seat(self):
        self.record_owned_launch()
        with (patch.object(a, "sdk", return_value={"exitCode": 0, "result": {"sessions": []}}) as sdk,
              patch.object(a, "revit_identities", return_value=[self.revit]), patch.object(a, "clean_home") as clean):
            with self.assertRaisesRegex(SystemExit, "seat and home are preserved"):
                a.teardown("drive")
            self.assertTrue(all(call.args[2] == ["session", "list", "--all"] for call in sdk.call_args_list))
            clean.assert_not_called()
        self.assertTrue(self.record.exists())

    def test_reused_pid_and_session_name_are_not_an_owned_generation(self):
        self.record_owned_launch()
        replacement = {**self.revit, "processStartUtc": "2026-12-04T12:19:31.1234567Z"}
        same_name = {**self.session, "process": replacement,
                     "receipt": {"receiptPath": str(self.root / "other-descriptor.json")}}
        reply = {"exitCode": 0, "result": {"sessions": [same_name],
                                          "processReadErrors": [{"candidatePid": 101}]}}
        with (patch.object(a, "sdk", return_value=reply) as sdk,
              patch.object(a, "revit_identities", return_value=[replacement]),
              patch.object(a, "census"), patch.object(a, "service", return_value=None),
              patch.object(a, "clean_home"), patch.object(a, "teardown_receipt")):
            a.teardown("drive")
            self.assertTrue(all(call.args[2] == ["session", "list", "--all"] for call in sdk.call_args_list))
        self.assertFalse(self.record.exists())

    def test_refused_existing_session_never_becomes_an_owned_stop_target(self):
        answer = {"exitCode": 3, "effect": {"name": "session.start", "state": "not-sent"},
                  "result": {"phase": "unresponsive", "session": self.session}}
        refused = subprocess.CompletedProcess([], 3, json.dumps(answer).encode(), b"")
        with (patch.object(a.subprocess, "run", return_value=refused),
              patch.object(a, "revit_identities", return_value=[])):
            a.sdk("drive", "start", self.start)
        self.assertEqual(seat.read(a.launch_record("drive")), {"owned": []})
        with (patch.object(a, "sdk") as sdk, patch.object(a, "service", return_value=None),
              patch.object(a, "census"), patch.object(a, "clean_home"), patch.object(a, "teardown_receipt")):
            a.teardown("drive")
            sdk.assert_not_called()
        self.assertFalse(self.record.exists())

    def test_completed_teardown_does_not_dispatch_an_sdk_stop_on_repeat(self):
        self.record_owned_launch()
        terminal = self.run_root / "ev" / "teardown.json"
        seat.publish(terminal, {"run": "drive", "sessionsStopped": ["mine"]})
        with (patch.object(a, "sdk") as sdk, patch.object(a, "service") as service,
              patch.object(a, "clean_home") as clean):
            a.teardown("drive")
            a.teardown("drive")
            sdk.assert_not_called()
            service.assert_not_called()
            clean.assert_not_called()
        self.assertFalse(self.record.exists())

    def test_unresolved_launch_holds_for_a_new_unreceipted_revit(self):
        launch = subprocess.CompletedProcess([], 1, b"no SDK envelope", b"")
        with (patch.object(a.subprocess, "run", return_value=launch),
              patch.object(a, "revit_identities", return_value=[])):
            self.assertEqual(a.sdk("drive", "start", self.start), {})
        with (patch.object(a, "sdk", return_value={"exitCode": 0, "result": {"sessions": []}}) as sdk,
              patch.object(a, "revit_identities", return_value=[self.revit]), patch.object(a, "clean_home") as clean):
            with self.assertRaisesRegex(SystemExit, "seat and home are preserved"):
                a.teardown("drive")
            self.assertTrue(all(call.args[2] == ["session", "list", "--all"] for call in sdk.call_args_list))
            clean.assert_not_called()
        with (patch.object(a, "sdk", return_value={"exitCode": 0, "result": {"sessions": []}}),
              patch.object(a, "revit_identities", return_value=[]), patch.object(a, "service", return_value=None),
              patch.object(a, "census"), patch.object(a, "clean_home"), patch.object(a, "teardown_receipt")):
            a.teardown("drive")
        self.assertFalse(self.record.exists())

    def test_detached_launch_without_a_settled_receipt_keeps_the_seat_even_if_empty(self):
        with (patch.object(a.subprocess, "run", return_value=subprocess.CompletedProcess([], 4, b"{}", b"")),
              patch.object(a, "revit_identities", return_value=[])):
            a.sdk("drive", "start", [*self.start, "--deadline", "3s"])
        with (patch.object(a, "sdk", return_value={"exitCode": 0, "result": {"sessions": []}}),
              patch.object(a, "revit_identities", return_value=[]), patch.object(a, "clean_home") as clean):
            with self.assertRaisesRegex(SystemExit, "seat and home are preserved"):
                a.teardown("drive")
            clean.assert_not_called()
        self.assertTrue(self.record.exists())


class DevSessionStartupTests(unittest.TestCase):
    def test_all_addins_plan_must_confirm_policy_before_start(self):
        for exit_code, quarantine in ((0, True), (2, False), (0, None)):
            with self.subTest(exit_code=exit_code, quarantine=quarantine):
                state = {"docs": ["sample.rvt"], "sessions": []}
                plan = {"exitCode": exit_code, "result": {"phase": "planned", "shape": {"quarantine": quarantine}}}
                started = {"exitCode": 0, "result": {"session": {
                    "case": "controlled-active", "shape": {"quarantine": False},
                }}}
                with (patch.object(a, "sdk", side_effect=[plan, started, {}]) as sdk,
                      patch.object(a, "save") as save, patch.object(a, "census")):
                    with self.assertRaisesRegex(SystemExit, "requested add-ins policy"):
                        a.dev_session("fixture", state, ["--all-addins"])
                sdk.assert_called_once_with("fixture", "session-start-plan", [
                    "session", "start", "--id", "acc-fixture", "--year", "2026", "--all-addins",
                    "--background", "--plan",
                ])
                self.assertEqual(state["sessions"], [])
                save.assert_not_called()

    def test_both_paths_require_a_controlled_active_start_before_opening_docs(self):
        for opt_out in (False, True):
            plan = {"exitCode": 0, "result": {"phase": "planned", "shape": {"quarantine": not opt_out}}}
            args = ["--all-addins"] if opt_out else []
            for exit_code, case in ((2, "controlled-active"), (0, "controlled-pending"), (0, "controlled-active")):
                with self.subTest(opt_out=opt_out, exit_code=exit_code, case=case):
                    state = {"docs": ["sample.rvt"], "sessions": []}
                    active = exit_code == 0 and case == "controlled-active"
                    started = {"exitCode": exit_code, "result": {"session": {
                        "case": case, "shape": {"quarantine": not opt_out},
                    }}}
                    replies = [plan, started, {}]
                    with (patch.object(a, "sdk", side_effect=replies) as sdk,
                          patch.object(a, "save"), patch.object(a, "census")):
                        if active:
                            a.dev_session("fixture", state, args)
                        else:
                            with self.assertRaisesRegex(SystemExit, "controlled-active"):
                                a.dev_session("fixture", state, args)
                    expected = ["session-start-plan", "session-start"]
                    if active:
                        expected.append("doc-open-0")
                    self.assertEqual([call.args[1] for call in sdk.call_args_list], expected)
                    self.assertEqual("--all-addins" in sdk.call_args_list[1].args[2], opt_out)
                    self.assertEqual(state["sessions"], ["acc-fixture"])

    def test_opt_out_refuses_a_hold_seen_only_after_the_plan(self):
        plan = {"exitCode": 0, "result": {"phase": "planned", "shape": {"quarantine": False}}}
        started = {"exitCode": 0, "result": {"session": {
            "case": "controlled-active", "shape": {"quarantine": True},
        }}}
        state = {"docs": ["sample.rvt"], "sessions": []}
        with patch.object(a, "sdk", side_effect=[plan, started]) as sdk, patch.object(a, "save"):
            with self.assertRaisesRegex(SystemExit, "requested add-ins policy"):
                a.dev_session("fixture", state, ["--all-addins"])
        self.assertEqual([call.args[1] for call in sdk.call_args_list], ["session-start-plan", "session-start"])

    def test_driver_requires_effective_quarantine_off_in_plan_and_session(self):
        with patch.object(sys, "path", [str(a.CHECKOUT / "ts" / "tests" / "e2e"), *sys.path]):
            import sdk_unwind_support as driver
        state = {"sessions": ["acc-fixture"], "host": {}}
        for planned, actual in ((False, False), (True, False), (False, True)):
            with self.subTest(planned=planned, actual=actual):
                plan = {"exitCode": 0, "result": {"phase": "planned", "shape": {"quarantine": planned}}}
                census = {"exitCode": 0, "result": {"sessions": [{
                    "id": "acc-fixture", "case": "controlled-active", "process": {"pid": 42},
                    "shape": {"quarantine": actual},
                }]}}
                with (patch.object(driver, "load_acceptance", return_value=a),
                      patch.object(driver, "acceptance_state", return_value=state),
                      patch.object(driver, "read_json", return_value=plan),
                      patch.object(a, "sdk", return_value=census)):
                    if planned or actual:
                        with self.assertRaisesRegex(AssertionError, "both allow all add-ins"):
                            driver.OwnedDrive("fixture", "j5")
                    else:
                        self.assertEqual(driver.OwnedDrive("fixture", "j5").process["pid"], 42)


def load_j3():
    import importlib.util
    path = a.CHECKOUT / "ts" / "tests" / "e2e" / "j-sdk-unwind-quarantine.py"
    with patch.object(sys, "path", [str(path.parent), *sys.path]):
        spec = importlib.util.spec_from_file_location("j3_quarantine", path)
        module = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(module)
    return module


class J3DisplayAndStoreTests(unittest.TestCase):
    def setUp(self):
        self.j3 = load_j3()

    def test_screen_saver_over_an_unlocked_display_passes(self):
        for desktop in ("Default", "Screen-saver"):
            self.j3.require_display({"InputDesktop": desktop, "LogonUIRunning": False})

    def test_locked_display_aborts(self):
        for reading in ({"InputDesktop": "Winlogon", "LogonUIRunning": False},
                        {"InputDesktop": "Screen-saver", "LogonUIRunning": True},
                        {"InputDesktop": None, "LogonUIRunning": False}):
            with self.subTest(reading=reading), self.assertRaisesRegex(AssertionError, "Display is locked"):
                self.j3.require_display(reading)

    def test_display_probe_reads_without_input(self):
        reading = json.loads(subprocess.run(
            ["powershell", "-NoProfile", "-NonInteractive", "-Command", self.j3.DISPLAY_PROBE],
            capture_output=True, text=True, check=True).stdout)
        self.assertEqual(set(reading), {"InputDesktop", "LogonUIRunning"})

    def test_store_compares_rows_and_flags_not_load_times(self):
        def raw(*rows):
            return json.dumps({"DisableAllAddIns": False, "AddInItemSettings": [
                {"Disabled": d, "GUID": g, "LoadTime": t, "Name": g, "Vendor": "V"} for g, d, t in rows]}).encode()
        before = self.j3.store_rows(raw(("a", False, 10)))
        during = self.j3.store_rows(raw(("a", True, 10), ("{FIX}", True, 0)))
        after = self.j3.store_rows(raw(("a", False, 99)))  # Revit's own LoadTime moved
        self.j3.require_store({"before": before, "during": before, "after": after}, "fix")
        for store, message in (
                ({"before": during, "during": during, "after": during}, "already had"),
                ({"before": before, "during": during, "after": after}, "changed the shared settings"),
                ({"before": before, "during": before, "after": during}, "changed the shared settings")):
            with self.subTest(message=message), self.assertRaisesRegex(AssertionError, message):
                self.j3.require_store(store, "fix")


class InstalledHostTests(unittest.TestCase):
    def test_sdk_owns_identity_and_issues_the_token_only_for_that_host(self):
        root = str(Path(tempfile.gettempdir()) / "pe-installed-fixture")
        app = str(Path(root) / "bin" / "host" / "Pe.Host.exe")
        installed = {"lane": "installed", "installation": {"root": root, "host": app, "sdk": "fixture-sdk"}}
        row = {"name": "host", "status": "running", "runsFrom": "installed", "sameIncarnation": True,
               "sourceRoot": None, "executablePath": app, "port": 42671, "pid": 123, "instanceId": "original",
               "processStartUtc": "2026-12-04T15:00:00.000Z"}
        listed = {"appBase": root, "services": [row]}
        waited = {"service": row, "state": "ok", "loopbackToken": "synthetic"}
        with patch.object(a, "sdk_result", side_effect=[listed, waited]) as invoke:
            self.assertEqual(a.service(installed), row)
            self.assertEqual(a.service_token(installed, row), "synthetic")
            args = invoke.call_args.args[1]
            self.assertEqual(args[0:3], ["service", "wait", "host"])
            self.assertEqual(args[args.index("--instance-id") + 1], row["instanceId"])
            self.assertEqual(args[args.index("--process-start-utc") + 1], row["processStartUtc"])
            self.assertEqual(invoke.call_args.kwargs["command"], ["fixture-sdk", "--installed"])
        changed = dict(waited, service=dict(row, instanceId="successor"))
        with patch.object(a, "sdk_result", return_value=changed), self.assertRaisesRegex(RuntimeError, "original"):
            a.service_token(installed, row)
        for status, lane in [("running", "dev"), ("unverified", "installed")]:
            foreign = dict(listed, services=[dict(row, status=status, runsFrom=lane)])
            with patch.object(a, "sdk_result", return_value=foreign), self.assertRaises(RuntimeError):
                a.service(installed)
        stale = dict(listed, services=[dict(row, status="stale", sameIncarnation=False)])
        with patch.object(a, "sdk_result", return_value=stale):
            self.assertIsNone(a.service(installed))


class Acquired(Exception):
    pass


if __name__ == "__main__":
    unittest.main()
