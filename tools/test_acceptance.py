"""Plain-assert checks for the setup logic in acceptance.py: python tools/test_acceptance.py. No Revit, no host."""

import hashlib, json, os, shutil, stat, subprocess, sys, tempfile, textwrap
import unittest
from contextlib import ExitStack
from datetime import datetime
from pathlib import Path
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parent))
import acceptance as a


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
    def refused(args: list[str], year: str, *said: str) -> None:
        try:
            a.pick_models(args, year)
        except SystemExit as e:
            assert all(text in str(e) for text in said) and "\n" not in str(e), e
        else:
            raise AssertionError("expected refusal")

    os.environ["PE_PRIVATE_FIXTURES"] = str(tmp)
    try:
        assert a.pick_models(["--model", "x.rvt=B.rvt"], "2026") == [["x.rvt", "B.rvt"]]  # a path needs no catalog
        refused([], "2026", "--model", "catalog.json")
        real = tmp / "Client Name.rvt"
        touch(real)
        rows = [{"key": "project-x-26", "path": {"value": str(real)}}, {"key": "project-y-26", "path": {"value": "Z:/gone.rvt"}},
                {"key": "project-z-26", "path": {"value": None}}]
        (tmp / a.MODEL_CATALOG).parent.mkdir(parents=True)
        (tmp / a.MODEL_CATALOG).write_text(json.dumps({"defaults": {"2026": "project-x-26"}, "models": rows}))
        assert a.pick_models([], "2026") == [[str(real), "A.rvt"]]
        assert a.pick_models(["--model", "project-x-26", "--model", "x.rvt"], "2026") == [[str(real), "project-x-26.rvt"], ["x.rvt"]]
        refused([], "2025", "Revit 2025")
        refused(["--model", "project-y-26"], "2026", "project-y-26", "It has: project-x-26")
    finally:
        del os.environ["PE_PRIVATE_FIXTURES"]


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
    source.chmod(stat.S_IREAD)
    try:
        mode = source.stat().st_mode
        a.copy_hashed(source, tmp / "copy.bin")
        shutil.copyfile(source, tmp / "copy.bin")  # what a drive does for its next clean copy
        assert source.stat().st_mode == mode
    finally:
        source.chmod(stat.S_IREAD | stat.S_IWRITE)


def test_isolated_home(tmp: Path) -> None:
    """Stop setup at its first custody save, before it can launch any process."""
    checkout = tmp / "checkout"
    (checkout / ".git").mkdir(parents=True)
    model = tmp / "model.rvt"
    touch(model)
    owner = tmp / "owner"
    owner.mkdir()
    names = ("CHECKOUT", "owner_home", "main_checkout", "save", "git", "revit_pids", "owner_files")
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
    a.revit_pids = lambda *_: []
    a.owner_files = lambda _: {}
    try:
        try:
            with patch.object(a, "run_command", return_value=0):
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
    service_file = home / ".local-state" / "services" / "host-source-t.json"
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


def test_restart_host(tmp: Path) -> None:
    """Two real HTTP servers stand in for the old and the new Host: one stops, leaving its file behind, and one is adopted."""
    program = tmp / "host.py"
    program.write_text(textwrap.dedent("""
        import json, os, sys, threading
        from http.server import BaseHTTPRequestHandler, HTTPServer
        from pathlib import Path
        class Host(BaseHTTPRequestHandler):
            def do_POST(self):
                self.send_response(200); self.end_headers(); self.wfile.write(b"{}")
                threading.Thread(target=server.shutdown).start()
        server = HTTPServer(("127.0.0.1", 0), Host)
        file = Path(sys.argv[1]); file.parent.mkdir(parents=True, exist_ok=True)
        file.with_suffix(".tmp").write_text(json.dumps({"port": server.server_port, "pid": os.getpid(), "sourceRoot": sys.argv[2], "token": "t"}))
        file.with_suffix(".tmp").replace(file)
        server.serve_forever()
    """))
    home = tmp / "Pe.Tools"
    file = home / ".local-state/services/host-source-t.json"
    children = []
    def alive(pid): return any(c.pid == pid and c.poll() is None for c in children)
    def start(argv, **options):
        children.append(real_popen(argv, **options))
        return children[-1]
    (tmp / "run").mkdir()
    (tmp / "ts/apps/host").mkdir(parents=True)
    state = {"home": str(home), "lane": "dev", "web": False, "sessions": ["acc-t"], "docs": [], "host": None}
    with patch.multiple(a, run_dir=lambda _: tmp / "run", CHECKOUT=tmp, pid_alive=alive, build_host=lambda *_, **_options: None, build_addin=lambda *_: None,
                        host_command=lambda _: [sys.executable, str(program), str(file), str(tmp)]), \
            patch.object(a.subprocess, "Popen", side_effect=start):
        try:
            a.launch_host("t", state)
            old = a.load("t")["host"]
            a.restart_host("t")
            new = a.load("t")
            assert not alive(old["pid"]) and alive(new["host"]["pid"]), (old, new["host"])
            assert a.service(new)["pid"] == new["host"]["pid"] and new["sessions"] == ["acc-t"], new
        finally:
            for child in children:
                child.kill(); child.wait()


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


class SetupTests(unittest.TestCase):
    def setUp(self):
        stack = ExitStack()
        self.addCleanup(stack.close)
        root = Path(stack.enter_context(tempfile.TemporaryDirectory()))
        self.tmp = Path(tempfile.mkdtemp(dir=root))
        stack.enter_context(patch.object(a.subprocess, "Popen", side_effect=fixture_process))
        stack.enter_context(patch.object(a, "require_setup_admission"))
        stack.enter_context(patch.object(a, "owner_home", return_value=root))
        stack.enter_context(patch.multiple(
            a, sdk=no_runtime, dev_session=no_runtime, setup_installed=no_runtime,
            installed_identity=no_runtime, processes=no_runtime, revit_pids=no_runtime,
        ))

    @unittest.skipUnless(os.name == "nt", "acceptance.main requires Windows")
    def test_help(self):
        test_help(self.tmp)

    def test_pod_build_skip(self):
        test_pod_build_skip(self.tmp)

    def test_pick_models(self):
        test_pick_models(self.tmp)

    def test_copy_hashed(self):
        test_copy_hashed(self.tmp)

    def test_isolated_home(self):
        test_isolated_home(self.tmp)

    def test_host_wait(self):
        test_host_wait(self.tmp)

    def test_restart_host(self):
        test_restart_host(self.tmp)

    def test_teardown_home(self):
        test_teardown_home(self.tmp)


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

    @unittest.skipUnless(os.name == "nt", "acceptance.main requires Windows")
    def test_commands_append_with_output_and_exit_status(self):
        a.save("drive", {"checkout": str(self.root), "home": str(self.root)})
        sdk = ["dotnet", "tool", "run", "pe-revit", "--", "version", "--state-root", str(self.root / ".local-state" / "sdk" / "state"), "--json"]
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

    @unittest.skipUnless(os.name == "nt", "acceptance.main requires Windows")
    def test_teardown_records_observed_stops_and_post_cleanup_residue(self):
        with tempfile.TemporaryDirectory(prefix="pe-accept-") as directory:
            home = Path(directory) / "Pe.Tools"
            home.mkdir()
            a.save("drive", {"checkout": str(self.root), "home": str(home), "lane": "dev",
                            "sessions": ["clean"], "revitPids": [20], "revitBefore": [10],
                            "host": {"pid": 22, "port": 3456}, "web": "http://127.0.0.1:4567"})
            owned = {"launchId": "clean", "state": "Ready", "process": {"pid": 20, "startTimeUtcTicks": 12345}}
            stopped_row = {"launchId": "clean", "state": "Stopped", "process": {"pid": 20, "startTimeUtcTicks": 12345}}
            for kind, pid in (("owned", 23), ("attached", 10)):
                browser = home / ".local-state" / "state" / "browser" / kind / "session.json"
                browser.parent.mkdir(parents=True)
                browser.write_text(json.dumps({"custody": kind, "pid": pid,
                                               "port": 5680 if kind == "owned" else 9999}))
            list_calls = []

            def execute(argv, **kwargs):
                self.assertEqual(Path(kwargs["cwd"]), self.root)
                if argv[0] == "git":
                    self.assertEqual(argv, ["git", "status", "--porcelain"])
                    self.assertFalse(home.exists())
                    return subprocess.CompletedProcess(argv, 0, " M changed.txt\n?? new.txt\n", "")
                self.assertEqual(argv[:5], ["dotnet", "tool", "run", "pe-revit", "--"])
                if argv[5:7] == ["session", "list"]:
                    list_calls.append(argv)
                    rows = [owned] if len(list_calls) == 1 else [stopped_row]
                    return subprocess.CompletedProcess(argv, 0, json.dumps(rows).encode(), b"")
                self.assertEqual(argv[5:12], ["session", "stop", "--launch", "clean", "--unsaved", "discard", "--force"])
                result = {"launchId": "clean", "processStop": {"confirmedDead": True}}
                return subprocess.CompletedProcess(argv, 0, json.dumps(result).encode(), b"")

            with patch.object(a, "census"), \
                    patch.object(a, "service", return_value=None), patch.object(a, "log"), \
                    patch.object(a, "processes", return_value=[{"ProcessId": i} for i in (10, 21, 23, 24, 25, 26)]), \
                    patch.object(a, "pid_alive", side_effect=lambda pid: pid == 23), \
                    patch.dict(os.environ, {"PE_ACCEPT_KEEP_HOME": "0"}), \
                    patch.object(a.subprocess, "run", side_effect=execute), patch("builtins.print"):
                a.main(["teardown", "drive"])
        receipt = json.loads((self.ev / "teardown.json").read_text())
        self.assertEqual(receipt["sessionsStopped"], ["clean"])
        self.assertEqual(receipt["livePids"], [23])
        self.assertEqual(receipt["gitStatus"], " M changed.txt\n?? new.txt")
        self.assertFalse(receipt["privateHomeExists"])

    def test_setup_snapshots_owner_and_guard_refuses_before_effect(self):
        checkout = self.root / "checkout"
        with patch.object(a, "run_dir", return_value=checkout / "drive"), \
                patch.object(a, "require_setup_admission"), patch.object(a, "git", return_value="head"), \
                patch.object(a, "revit_pids", return_value=[10]), \
                patch.object(a, "run_command", return_value=0), \
                patch.object(a.subprocess, "Popen", side_effect=Acquired):
            with self.assertRaises(Acquired):
                a.setup("drive", ["--host-only"])
            state = a.load("drive")
        self.addCleanup(shutil.rmtree, Path(state["home"]).parent)
        state["serviceBefore"] = {"pid": 11, "port": 5432}
        a.save("drive", state)

        def execute(argv, **kwargs):
            if argv[5:7] == ["session", "list"]:
                return subprocess.CompletedProcess(
                    argv, 0, json.dumps([{"launchId": "mine", "state": "Ready", "process": {"pid": 10}}]).encode(), b""
                )
            self.assertEqual(argv[5:9], ["session", "stop", "--pid", "12"])
            return subprocess.CompletedProcess(
                argv, 0, json.dumps({"launchId": "other", "processStop": {"confirmedDead": True}}).encode(), b""
            )

        with patch.object(a.subprocess, "run", side_effect=execute) as command, \
                patch.object(a, "service", return_value={"pid": 99, "port": 5432}), \
                patch.object(a.urllib.request, "build_opener", side_effect=no_runtime), patch("builtins.print"):
            with self.assertRaisesRegex(SystemExit, r"owner.*10"):
                a.sdk("drive", "stop", ["session", "stop", "--pid", "10"])
            with self.assertRaisesRegex(SystemExit, r"owner.*10"):
                a.sdk("drive", "hr", ["session", "hr", "--launch", "mine", "--restart"])
            with self.assertRaisesRegex(SystemExit, r"owner.*Revit"):
                a.sdk("drive", "implicit", ["docs", "open", "--path", "model.rvt"])
            with self.assertRaisesRegex(SystemExit, r"owner.*5432"):
                a.http(state, "anon", "POST", "/admin/shutdown")
            self.assertEqual(command.call_count, 1)
            code, payload = a.sdk_call("drive", "allowed", ["session", "stop", "--pid", "12"])
            self.assertEqual(code, 0)
            self.assertTrue(payload["processStop"]["confirmedDead"])
        self.assertEqual(state["revitBefore"], [10])


class CleanroomCustodyTests(unittest.TestCase):
    def setUp(self):
        temporary = tempfile.TemporaryDirectory(prefix="pe-accept-custody-")
        self.addCleanup(temporary.cleanup)
        self.root = Path(temporary.name)
        self.run_root = self.root / "drive"
        (self.run_root / "ev").mkdir(parents=True)
        patcher = patch.object(a, "run_dir", return_value=self.run_root)
        patcher.start()
        self.addCleanup(patcher.stop)
        a.save("drive", {"checkout": str(self.root), "home": str(self.root), "lane": "dev", "sessions": ["mine"]})

    def test_teardown_stops_only_owned_sessions_and_ignores_unrelated_revit(self):
        owned = {"launchId": "mine", "state": "Ready", "process": {"pid": 101, "startTimeUtcTicks": 1}}
        stopped_owned = {"launchId": "mine", "state": "Stopped", "process": {"pid": 101, "startTimeUtcTicks": 1}}
        unrelated = {"launchId": "other", "state": "Ready", "process": {"pid": 202, "startTimeUtcTicks": 2}}

        def fake_sdk_call(_run, label, args):
            if args[:2] == ["session", "stop"]:
                self.assertEqual(args, ["session", "stop", "--launch", "mine", "--unsaved", "discard", "--force"])
                return 0, {"launchId": "mine", "processStop": {"confirmedDead": True}}
            self.assertEqual(args, ["session", "list"])
            return 0, [owned if label == "before-stop-census" else stopped_owned, unrelated]

        with (patch.object(a, "sdk_call", side_effect=fake_sdk_call),
              patch.object(a, "service", return_value=None),
              patch.object(a, "census"),
              patch.object(a, "clean_home") as clean,
              patch.object(a, "teardown_receipt")):
            a.teardown("drive")
        clean.assert_called_once()

    def test_teardown_preserves_home_when_owned_session_stays_active(self):
        owned = {"launchId": "mine", "state": "Ready", "process": {"pid": 101, "startTimeUtcTicks": 1}}
        with (patch.object(a, "sdk_call", side_effect=[
                (0, [owned]),
                (1, {"ok": False}),
                (0, [owned]),
              ]),
              patch.object(a, "clean_home") as clean):
            with self.assertRaisesRegex(SystemExit, "home is preserved"):
                a.teardown("drive")
        clean.assert_not_called()

    def test_completed_teardown_does_not_dispatch_an_sdk_stop_on_repeat(self):
        terminal = self.run_root / "ev" / "teardown.json"
        terminal.write_text(json.dumps({"run": "drive", "sessionsStopped": ["mine"]}), encoding="utf8")
        with (patch.object(a, "sdk_call") as sdk_call, patch.object(a, "service") as service,
              patch.object(a, "clean_home") as clean, patch("builtins.print")):
            a.teardown("drive")
            a.teardown("drive")
        sdk_call.assert_not_called()
        service.assert_not_called()
        clean.assert_not_called()


class DevSessionStartupTests(unittest.TestCase):
    def test_the_addin_is_built_for_the_net_that_the_installed_revit_runs_on(self):
        with tempfile.TemporaryDirectory() as folder, patch.dict(os.environ, ProgramFiles=folder):
            revit = Path(folder) / "Autodesk/Revit 2026"
            revit.mkdir(parents=True)
            self.assertEqual(a.revit_runtime("2026"), [])
            (revit / "RevitNET.runtimeconfig.json").write_text('{"runtimeOptions": {"tfm": "net10.0"}}', encoding="utf-8")
            self.assertEqual(a.revit_runtime("2026"), ["-p:PeRevitClr=net10.0"])

    def test_all_addins_plan_must_confirm_policy_before_start(self):
        for exit_code, shape in ((0, "isolated"), (2, "userWithAddins"), (0, None)):
            with self.subTest(exit_code=exit_code, shape=shape):
                state = {"docs": ["sample.rvt"], "sessions": []}
                plan = {"shape": shape, "snapshot": True}
                with (patch.object(a, "sdk_call", return_value=(exit_code, plan)) as sdk_call,
                      patch.object(a, "save") as save, patch.object(a, "census")):
                    with self.assertRaisesRegex(SystemExit, "launch shape 'userWithAddins'"):
                        a.dev_session("fixture", state, ["--all-addins"])
                sdk_call.assert_called_once_with("fixture", "session-start-plan", [
                    "session", "start", "--lane", "dev", "--launch-id", "acc-fixture", "--year", "2026",
                    "--project", a.ADDIN, "--snapshot", "--all-addins", "--background", "--plan",
                ])
                self.assertEqual(state["sessions"], [])
                save.assert_not_called()

    def test_both_paths_require_a_ready_start_before_opening_docs(self):
        for opt_out in (False, True):
            shape = "userWithAddins" if opt_out else "isolated"
            plan = {"shape": shape, "snapshot": True}
            args = ["--all-addins"] if opt_out else []
            for exit_code, session_state in ((2, "Ready"), (0, "Launching"), (0, "Ready")):
                with self.subTest(opt_out=opt_out, exit_code=exit_code, session_state=session_state):
                    state = {"docs": ["sample.rvt"], "sessions": []}
                    active = exit_code == 0 and session_state == "Ready"
                    started = {"session": {"launchId": "acc-fixture", "state": session_state, "shape": shape}}
                    replies = [(0, plan), (exit_code, started), (0, {})]
                    with (patch.object(a, "sdk_call", side_effect=replies) as sdk_call,
                          patch.object(a, "save"), patch.object(a, "census")):
                        if active:
                            a.dev_session("fixture", state, args)
                        else:
                            with self.assertRaisesRegex(SystemExit, "Ready session"):
                                a.dev_session("fixture", state, args)
                    expected = ["session-start-plan", "session-start"]
                    if active:
                        expected.append("doc-open-0")
                    self.assertEqual([call.args[1] for call in sdk_call.call_args_list], expected)
                    self.assertEqual("--all-addins" in sdk_call.call_args_list[1].args[2], opt_out)
                    self.assertEqual(state["sessions"], ["acc-fixture"])

    def test_opt_out_refuses_wrong_shape_seen_only_after_the_plan(self):
        plan = {"shape": "userWithAddins", "snapshot": True}
        started = {"session": {"launchId": "acc-fixture", "state": "Ready", "shape": "isolated"}}
        state = {"docs": ["sample.rvt"], "sessions": []}
        with patch.object(a, "sdk_call", side_effect=[(0, plan), (0, started)]) as sdk_call, patch.object(a, "save"):
            with self.assertRaisesRegex(SystemExit, "shape 'userWithAddins'"):
                a.dev_session("fixture", state, ["--all-addins"])
        self.assertEqual([call.args[1] for call in sdk_call.call_args_list], ["session-start-plan", "session-start"])

    def test_configuration_passes_through_to_plan_and_start(self):
        plan = {"shape": "userWithAddins", "snapshot": True}
        started = {"session": {"launchId": "acc-fixture", "state": "Ready", "shape": "userWithAddins"}}
        state = {"docs": ["sample.rvt"], "sessions": [], "devYear": "2025"}
        with (patch.object(a, "sdk_call", side_effect=[(0, plan), (0, started), (0, {})]) as sdk_call,
              patch.object(a, "save"), patch.object(a, "census")):
            a.dev_session("fixture", state, ["--all-addins", "--configuration", "release.r25"])
        expected_start = [
            "session", "start", "--lane", "dev", "--launch-id", "acc-fixture", "--year", "2025",
            "--project", a.ADDIN, "--configuration", "release.r25", "--snapshot", "--all-addins", "--background",
        ]
        self.assertEqual(sdk_call.call_args_list[0].args[2], [*expected_start, "--plan"])
        self.assertEqual(sdk_call.call_args_list[1].args[2], expected_start)

    def test_setup_validates_configuration_option(self):
        for bad in (
            ["--installed", "--configuration", "Release.R25"],
            ["--host-only", "--configuration", "Release.R25"],
            ["--configuration"],
            ["--configuration", "   "],
            ["--configuration", "--web"],
            ["--configuration", "Release.R26", "--configuration", "Debug.R26"],
        ):
            with self.subTest(args=bad), patch.object(a, "require_setup_admission"):
                with self.assertRaisesRegex(SystemExit, "--configuration requires"):
                    a.setup("cfg-bad", bad)

    def test_snapshot_default_and_hot_reload_opt_in(self):
        for args, expected_snapshot in (([], True), (["--snapshot"], True), (["--hot-reload"], False)):
            with self.subTest(args=args):
                plan = {"shape": "isolated", "snapshot": expected_snapshot}
                started = {"session": {"launchId": "acc-fixture", "state": "Ready", "shape": "isolated"}}
                state = {"docs": ["sample.rvt"], "sessions": []}
                with (patch.object(a, "sdk_call", side_effect=[(0, plan), (0, started), (0, {})]) as sdk_call,
                      patch.object(a, "save"), patch.object(a, "census")):
                    a.dev_session("fixture", state, args)
                start_argv = sdk_call.call_args_list[1].args[2]
                self.assertEqual("--snapshot" in start_argv, expected_snapshot)
                self.assertEqual(sdk_call.call_args_list[0].args[2], [*start_argv, "--plan"])

        wrong_plan = {"shape": "isolated", "snapshot": False}
        with patch.object(a, "sdk_call", return_value=(0, wrong_plan)), patch.object(a, "save") as save:
            with self.assertRaisesRegex(SystemExit, "snapshot=True"):
                a.dev_session("fixture", {"docs": ["sample.rvt"], "sessions": []}, [])
        save.assert_not_called()

    def test_reuse_flag_and_keep_warm_forward_reuse_to_session_start(self):
        plan = {"shape": "isolated", "snapshot": True}
        started = {"session": {"launchId": "acc-fixture", "state": "Ready", "shape": "isolated"}}
        for env_val, args in (("", ["--reuse"]), ("1", [])):
            with self.subTest(env_val=env_val, args=args):
                state = {"docs": ["sample.rvt"], "sessions": []}
                with (patch.dict(os.environ, {"PE_KEEP_WARM": env_val}, clear=False),
                      patch.object(a, "sdk_call", side_effect=[(0, plan), (0, started), (0, {})]) as sdk_call,
                      patch.object(a, "save"), patch.object(a, "census")):
                    a.dev_session("fixture", state, args)
                self.assertIn("--reuse", sdk_call.call_args_list[1].args[2])

    def test_setup_validates_snapshot_and_hot_reload_options(self):
        cases = (
            (["--snapshot", "--hot-reload"], "mutually exclusive"),
            (["--installed", "--snapshot"], "dev Revit setup"),
            (["--installed", "--hot-reload"], "dev Revit setup"),
            (["--host-only", "--snapshot"], "dev Revit setup"),
            (["--host-only", "--hot-reload"], "dev Revit setup"),
            (["--configuration", "Release.R26", "--hot-reload"], "non-Debug configuration"),
        )
        for bad, pattern in cases:
            with self.subTest(args=bad), patch.object(a, "require_setup_admission"):
                with self.assertRaisesRegex(SystemExit, pattern):
                    a.setup("snap-bad", bad)

    def test_setup_has_a_serving_host_before_it_starts_revit(self):
        events = []
        with tempfile.TemporaryDirectory() as folder:
            root = Path(folder)
            model = root / "sample.rvt"
            model.write_bytes(b"rvt")
            run_root = root / "run"

            class FakeProc:
                pid = 777
                def poll(self):
                    return None

            def fake_sdk_call(run, name, argv):
                events.append(("sdk", name))
                if name == "session-start-plan":
                    return 0, {"shape": "isolated", "snapshot": True}
                if name == "session-start":
                    current = a.load(run)
                    current["revitPids"] = [999]
                    a.save(run, current)
                    return 0, {"session": {"launchId": "acc-parallel", "state": "Ready", "shape": "isolated"}}
                return 0, {}

            def fake_adopt(run, state, launcher, alive, patience=180):
                events.append(("adopt_host", launcher, list(state.get("sessions", []))))
                state["host"] = {"launcher": launcher, "pid": 888, "port": 12345, "service": "host.json"}
                a.save(run, state)

            def fake_census(run, label):
                current = a.load(run)
                events.append(("census", label, current["host"]["pid"], current["sessions"], current["revitPids"]))

            with (patch.object(a, "require_setup_admission"), patch.object(a, "build_host"),
                  patch.object(a, "build_addin", side_effect=lambda *_: events.append(("addin-built",))),
                  patch.object(a, "owner_home", return_value=root / "owner"),
                  patch.object(a, "run_dir", return_value=run_root),
                  patch.object(a, "revit_pids", return_value=[]),
                  patch.object(a, "owner_files", return_value={}), patch.object(a, "git", return_value="head"),
                  patch.object(a, "sdk_call", side_effect=fake_sdk_call),
                  patch.object(a.subprocess, "Popen", return_value=FakeProc()),
                  patch.object(a, "adopt_host", side_effect=fake_adopt),
                  patch.object(a, "census", side_effect=fake_census)):
                (root / "owner").mkdir()
                a.setup("parallel", ["--model", str(model)])
                state = a.load("parallel")
            shutil.rmtree(Path(state["home"]).parent, ignore_errors=True)
        self.assertEqual(events, [
            ("addin-built",),
            ("sdk", "session-start-plan"),
            ("adopt_host", 777, []),
            ("sdk", "session-start"),
            ("sdk", "doc-open-0"),
            ("census", "setup", 888, ["acc-parallel"], [999]),
        ])
        self.assertTrue(state["snapshot"])
        self.assertEqual(state["host"]["pid"], 888)
        self.assertEqual(state["revitPids"], [999])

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


class BuildBeforeRevitTests(unittest.TestCase):
    """Real temp git repo checks for host-build reuse (including dirty checkouts) and refusing fresh web builds while Revit is open."""

    def make_repo(self) -> Path:
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        repo = Path(folder.name).resolve()
        (repo / ".gitignore").write_text(".artifacts/\nts/node_modules/\nts/packages/ui/dist/\nts/apps/host/dist/\nts/apps/web/dist/\n", encoding="utf-8")
        (repo / "ts/src/app.ts").parent.mkdir(parents=True, exist_ok=True)
        (repo / "ts/src/app.ts").write_text("export const v = 1;\n", encoding="utf-8")
        (repo / "ts/node_modules").mkdir(parents=True, exist_ok=True)
        for args in (["init", "-q"], ["add", "."], ["-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", "init"]):
            subprocess.run(["git", *args], cwd=repo, check=True)
        return repo

    def write_dist(self, repo: Path, web: bool) -> None:
        outputs = ["ts/packages/ui/dist/pe-ui.css", "ts/packages/ui/dist/pe-ui.js"]
        if web:
            outputs.extend(["ts/apps/host/dist/pe-plugin.mjs", "ts/apps/web/dist/client/pe-web-build.json"])
        for rel in outputs:
            target = repo / rel
            target.parent.mkdir(parents=True, exist_ok=True)
            target.write_text(f"built:{rel}", encoding="utf-8")

    def test_dirty_checkout_reuses_web_build_without_reinstalling_and_forbids_fresh_web_while_revit_lives(self):
        repo = self.make_repo()
        # Dirty the checkout before the initial setup build.
        (repo / "ts/src/app.ts").write_text("export const v = 2;\n", encoding="utf-8")
        commands = []

        def fake_run_command(*argv, **kwargs):
            commands.append(argv)
            if argv[:4] == ("pnpm", "--filter", "@pe/ui", "build"):
                self.write_dist(repo, web=False)
            elif argv[:4] == ("pnpm", "--filter", "@pe/web", "build"):
                self.write_dist(repo, web=True)
            return 0

        run_root = repo / ".artifacts/accept/run1"
        run_root.mkdir(parents=True, exist_ok=True)
        state = {"run": "run1", "lane": "dev", "web": True, "t3Dir": None, "host": None, "revitPids": [4242], "home": str(repo / "home")}
        (run_root / "run.json").write_text(json.dumps(state), encoding="utf-8")

        with (patch.object(a, "CHECKOUT", repo),
              patch.object(a, "run_dir", return_value=run_root),
              patch.object(a, "run_command", side_effect=fake_run_command),
              patch.object(a, "pid_alive", side_effect=lambda pid: pid == 4242),
              patch.object(a, "service", return_value=None),
              patch.object(a, "launch_host") as launch_host):
            # 1. Fresh web build before Revit launches writes host-build.json even on a dirty checkout.
            a.build_host(True, None, reuse=False)
            self.assertTrue(commands)
            self.assertTrue((repo / ".artifacts/accept/host-build.json").is_file())
            commands.clear()

            # 2. Same-run Host restart while owned Revit PID lives reuses the dirty build with ZERO commands (no pnpm install, no Vite).
            a.restart_host("run1", web=True, reuse_build=False)
            self.assertEqual(commands, [])
            launch_host.assert_called_once()

            # 3. Editing TS invalidates the receipt; restart_host refuses a fresh web build while owned Revit PID holds memory.
            (repo / "ts/src/app.ts").write_text("export const v = 3;\n", encoding="utf-8")
            with self.assertRaisesRegex(SystemExit, "Refusing a fresh web build while owned Revit PID"):
                a.restart_host("run1", web=True, reuse_build=True)
            self.assertEqual(commands, [])

    def test_restart_host_refuses_first_time_web_build_when_revit_was_started_without_web(self):
        repo = self.make_repo()
        commands = []

        def fake_run_command(*argv, **kwargs):
            commands.append(argv)
            if argv[:4] == ("pnpm", "--filter", "@pe/ui", "build"):
                self.write_dist(repo, web=False)
            return 0

        run_root = repo / ".artifacts/accept/run-noweb"
        run_root.mkdir(parents=True, exist_ok=True)
        state = {"run": "run-noweb", "lane": "dev", "web": False, "t3Dir": None, "host": None, "revitPids": [5151], "home": str(repo / "home")}
        (run_root / "run.json").write_text(json.dumps(state), encoding="utf-8")

        with (patch.object(a, "CHECKOUT", repo),
              patch.object(a, "run_dir", return_value=run_root),
              patch.object(a, "run_command", side_effect=fake_run_command),
              patch.object(a, "pid_alive", side_effect=lambda pid: pid == 5151)):
            a.build_host(False, None, reuse=False)
            commands.clear()
            with self.assertRaisesRegex(SystemExit, "Refusing a fresh web build while owned Revit PID"):
                a.restart_host("run-noweb", web=True, reuse_build=True)
            self.assertEqual(commands, [])


    def test_a_commit_that_changes_no_build_input_reuses_both_builds_and_any_other_change_builds_again(self):
        repo = self.make_repo()
        commands = []

        def fake_run_command(*argv, **kwargs):
            commands.append(argv)
            if "@pe/ui" in argv:
                self.write_dist(repo, web=False)
            if a.ADDIN in argv:
                (out := repo / "dotnet/Pe.App/bin/Debug.R26/net8.0-windows/Pe.App.dll").parent.mkdir(parents=True, exist_ok=True)
                out.write_text(f"add-in {len(commands)}", encoding="utf-8")
            return 0

        def commit(path: str, text: str) -> None:
            (repo / path).parent.mkdir(parents=True, exist_ok=True)
            (repo / path).write_text(text, encoding="utf-8")
            for args in (["add", "."], ["-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", path]):
                subprocess.run(["git", *args], cwd=repo, check=True)

        def builds() -> list[str]:
            commands.clear()
            a.build_host(False, None, reuse=True)
            a.build_addin("2026", None)
            return [kind for kind, name in (("host", "@pe/ui"), ("addin", a.ADDIN)) if any(name in argv for argv in commands)]

        with (patch.object(a, "CHECKOUT", repo), patch.object(a, "run_command", side_effect=fake_run_command),
              patch.object(a, "revit_runtime", side_effect=lambda year: runtime)):
            runtime = []
            (repo / ".gitignore").open("a", encoding="utf-8").write("bin/\n")
            commit("tools/workstation.py", "1")
            commit("dotnet/Pe.App/App.cs", "1")
            self.assertEqual(builds(), ["host", "addin"])
            self.assertEqual(builds(), [])
            commit("tools/drives/rooms.py", "1")
            commit("docs/note.md", "1")
            self.assertEqual(builds(), [])
            commit("ts/src/app.ts", "changed")
            self.assertEqual(builds(), ["host"])
            commit(".config/dotnet-tools.json", "a new pe-revit")
            self.assertEqual(builds(), ["host", "addin"])
            commit("tools/workstation.py", "changed")
            self.assertEqual(builds(), ["host", "addin"])
            (repo / "dotnet/Pe.App/App.cs").write_text("an edit that is not committed", encoding="utf-8")
            self.assertEqual(builds(), ["host", "addin"])
            (repo / "dotnet/Pe.App/New.cs").write_text("a new file", encoding="utf-8")
            self.assertEqual(builds(), ["host", "addin"])
            (repo / "dotnet/Pe.App/bin/Debug.R26/net8.0-windows/Pe.App.dll").write_text("another build wrote here", encoding="utf-8")
            self.assertEqual(builds(), ["addin"])
            runtime = ["-p:PeRevitClr=net10.0"]
            self.assertEqual(builds(), ["addin"])
            self.assertEqual(builds(), [])


class PrepareJobTests(unittest.TestCase):
    def test_a_drive_is_read_before_it_takes_a_seat(self):
        import prepare_job
        with tempfile.TemporaryDirectory() as folder, patch.object(a, "CHECKOUT", Path(folder)):
            def drive(text: str, *more: str):
                (Path(folder) / "d.py").write_text(text, encoding="utf-8")
                return prepare_job.needs(["python", "d.py", *more])
            self.assertEqual(drive('d.setup("--web", "--model", M)'), {"web": True, "year": "2026"})
            self.assertEqual(drive('d.setup("--year", "2025", "--all-addins")'), {"web": False, "year": "2025"})
            self.assertEqual(drive("d.setup(*sys.argv[1:])", "--web"), {"web": True, "year": "2026"})
            self.assertIsNone(drive("print(1)"))
            self.assertIsNone(prepare_job.needs(["dotnet", "tool", "run", "pe-revit"]))
            with self.assertRaisesRegex(SystemExit, "d.py:1: "):
                drive("d.setup((")
            with self.assertRaisesRegex(SystemExit, "gone.py is not in this commit"):
                prepare_job.needs(["python", "gone.py"])

    def test_a_ts_drive_is_read_and_syntax_checked_before_it_takes_a_seat(self):
        import prepare_job
        with tempfile.TemporaryDirectory() as folder, patch.object(a, "CHECKOUT", Path(folder)):
            def drive(text: str, *more: str):
                (Path(folder) / "d.ts").write_text(text, encoding="utf-8")
                return prepare_job.needs(["node", "d.ts", *more])
            self.assertEqual(drive('const x: string = "a"; d.setup("--web", "--model", x);'), {"web": True, "year": "2026"})
            self.assertEqual(drive('d.setup("--year", "2025", "--all-addins");'), {"web": False, "year": "2025"})
            self.assertEqual(drive("d.setup(...process.argv.slice(2));", "--web"), {"web": True, "year": "2026"})
            self.assertEqual(prepare_job.needs(["node", "--no-warnings", "d.ts", "--web"]), {"web": True, "year": "2026"})
            self.assertEqual(
                prepare_job.needs(["python", "tools/workstation.py", "with-sdk-source", "--", "node", "d.ts", "--web"]),
                {"web": True, "year": "2026"},
            )
            self.assertIsNone(
                prepare_job.needs(["pnpm", "--dir", "ts/apps/host", "exec", "vp", "test", "run", "tests/open-plan.test.ts"])
            )
            self.assertIsNone(prepare_job.needs(["node", "-e", "tests/open-plan.test.ts"]))
            self.assertIsNone(drive("console.log(1);"))
            with self.assertRaisesRegex(SystemExit, "d.ts:"):
                drive("d.setup((")
            with self.assertRaisesRegex(SystemExit, "gone.ts is not in this commit"):
                prepare_job.needs(["node", "gone.ts"])


class InstalledLayoutTests(unittest.TestCase):
    def test_installed_identity_reads_wix5_product_install_layout(self):
        with tempfile.TemporaryDirectory() as folder:
            root = Path(folder)
            manifest = {
                "product": "Pe.Tools",
                "vendor": "Positive Energy",
                "version": "0.7.54",
                "lane": "installed",
                "payloads": [
                    {"type": "Cli", "name": "pe-revit", "source": "cli/pe-revit", "entry": "pe-revit.exe", "entryPath": "cli/pe-revit/pe-revit.exe"},
                    {"type": "VersionedApp", "name": "host", "source": "apps/host", "entry": "Pe.Host.exe", "entryPath": "apps/host/Pe.Host.exe"},
                    {"type": "VersionedApp", "name": "pea", "source": "apps/pea", "entry": "pea.exe", "entryPath": "apps/pea/pea.exe"},
                ],
            }
            (root / "product.install.json").write_text(json.dumps(manifest), encoding="utf-8")
            for rel in ("cli/pe-revit/pe-revit.exe", "apps/host/Pe.Host.exe", "apps/pea/pea.exe", "Pe.Revit.Updater.exe"):
                touch(root / rel)
            with patch.object(a, "LOCAL", root):
                identity = a.installed_identity()
            self.assertEqual(identity["version"], "0.7.54")
            self.assertEqual(Path(identity["manifest"]), root / "product.install.json")
            self.assertEqual(Path(identity["sdk"]), root / "cli/pe-revit/pe-revit.exe")
            self.assertEqual(Path(identity["host"]), root / "apps/host/Pe.Host.exe")
            self.assertEqual(Path(identity["pea"]), root / "apps/pea/pea.exe")
            self.assertEqual(Path(identity["updater"]), root / "Pe.Revit.Updater.exe")
            self.assertIn("updater", identity["sha256"])

    def test_installed_addin_manifest_and_setup_installed_product_spec(self):
        with tempfile.TemporaryDirectory() as folder:
            root = Path(folder)
            install_root = root / "install"
            appdata = root / "roaming"
            addin = appdata / "Autodesk/Revit/Addins/2025/Pe.App.addin"
            touch(addin)
            resolved = a.installed_addin_manifest("2025", install_root=install_root, appdata=appdata)
            self.assertEqual(resolved, addin)

            run_root = root / "run"
            (run_root / "ev").mkdir(parents=True)
            state = {
                "home": str(root / "home"),
                "lane": "installed",
                "docs": [],
                "sessions": [],
                "serviceBefore": None,
                "revitBefore": [],
                "installation": {"root": str(install_root), "version": "0.7.54", "sdk": str(install_root / "cli/pe-revit/pe-revit.exe"), "host": str(install_root / "apps/host/Pe.Host.exe")},
            }
            seen = []

            def fake_sdk(run, label, argv):
                seen.append((label, argv))
                if label == "sessions-before":
                    return 0, []
                return 1, {"lane": "dev"}

            with (patch.object(a, "run_dir", return_value=run_root),
                  patch.object(a, "installed_addin_manifest", return_value=addin),
                  patch.object(a, "sdk_call", side_effect=fake_sdk)):
                with self.assertRaisesRegex(SystemExit, "Installed session plan"):
                    a.setup_installed("inst", state, [])
            plan_argv = seen[1][1]
            idx = plan_argv.index("--product")
            self.assertEqual(plan_argv[idx + 1], f"Pe.Tools=PeTools:{addin}")


class Acquired(Exception):
    pass


if __name__ == "__main__":
    unittest.main(verbosity=2)
