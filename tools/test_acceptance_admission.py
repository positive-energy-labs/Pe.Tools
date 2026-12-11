"""Deterministic setup boundary tests. No discovery, copies or native processes may escape."""
import io
import json
import ctypes
import os
import shlex
import subprocess
import sys
import tempfile
import unittest
from contextlib import ExitStack, redirect_stderr, redirect_stdout
from pathlib import Path
from unittest.mock import Mock, patch

sys.path.insert(0, str(Path(__file__).resolve().parent))
import acceptance as a


class Acquisition(Exception):
    pass


def trapped(*args, **kwargs):
    print("ACQUISITION", file=sys.stderr)
    raise Acquisition()


def barriers(stack):
    for name in ("owner_home", "main_checkout", "installed_identity", "pick_models", "owner_files",
                 "copy_hashed", "sdk", "dev_session", "setup_installed", "adopt_host", "processes", "listeners",
                 "revit_pids"):
        stack.enter_context(patch.object(a, name, side_effect=trapped))
    stack.enter_context(patch.object(a.subprocess, "Popen", side_effect=trapped))
    stack.enter_context(patch.object(a.shutil, "copytree", side_effect=trapped))
    stack.enter_context(patch.object(a.shutil, "copy2", side_effect=trapped))


def machine_result(code=3, output=None):
    return subprocess.CompletedProcess([], code, output or json.dumps({"verdict": "HOLD", "kind": "revit-drive"}), "")


class AdmissionTests(unittest.TestCase):
    def test_t3_path_requires_dev_web_and_a_built_server_before_acquisition(self):
        for args in (["--t3-dir", "unused"],
                     ["--web", "--t3-dir", "missing-t3-runtime"]):
            with self.subTest(args=args), ExitStack() as stack:
                barriers(stack)
                stack.enter_context(patch.object(a, "require_setup_admission"))
                with self.assertRaisesRegex(SystemExit, "--t3-dir"):
                    a.setup("guard", args)

    def test_t3_adopts_the_owned_service_as_its_browser_origin(self):
        state = {"web": True, "t3Port": 43210}
        service = {"pid": 42, "port": 43210, "file": "claim.json"}
        with patch.object(a, "service", return_value=service), \
                patch.object(a, "refuse_owner") as owner, \
                patch.object(a, "save"), patch.object(a, "log"), \
                patch.object(a, "read_log", side_effect=AssertionError("T3 does not use a Vite log")):
            a.adopt_host("drive", state, 41, lambda: True)
        owner.assert_called_once_with(state, 42, 43210)
        self.assertEqual(state["web"], "http://127.0.0.1:43210")
        self.assertEqual(state["host"], {"launcher": 41, "pid": 42, "port": 43210,
                                         "service": "claim.json"})

    def test_denials_precede_every_acquisition(self):
        readings = [machine_result(), machine_result(0), machine_result(4, '{"verdict":"REFUSE"}'),
                    machine_result(0, '{"verdict":"REFUSE","kind":"revit-drive"}'),
                    machine_result(0, ' '), machine_result(0, 'broken'), machine_result(0, 'null'),
                    machine_result(0, '{}'), machine_result(0, '[]'),
                    machine_result(0, '{"verdict":"ADMIT"}'),
                    machine_result(0, '{"verdict":"ADMIT","kind":"browser"}'),
                    machine_result(1, '{"verdict":"ADMIT","kind":"revit-drive"}'),
                    machine_result(0, '{"verdict":"ADMIT","kind":"revit-drive","error":"bad"}'),
                    OSError("missing interpreter"), subprocess.TimeoutExpired("machine", 8)]
        for args in ([], ["--web"], ["--installed"]):
            for reading in readings:
                with self.subTest(args=args, reading=reading), ExitStack() as stack:
                    barriers(stack)
                    command = stack.enter_context(patch.object(a.subprocess, "run",
                        **({"side_effect": reading} if isinstance(reading, Exception) else {"return_value": reading})))
                    with self.assertRaises(SystemExit):
                        a.setup("guard", args)
                    self.assertEqual(command.call_count, 1)
                    self.assertEqual(command.call_args.args[0], [sys.executable,
                        str(a.CHECKOUT / ".agents/skills/execute/machine.py"), "admit", "revit-drive", "--json"])

    def test_wait_admission_rereads_until_admit_or_deadline(self):
        with ExitStack() as stack:
            sleep = stack.enter_context(patch.object(a.time, "sleep"))
            reading = stack.enter_context(patch.object(a, "admission_refusal", side_effect=["HOLD 1", "HOLD 2", None]))
            a.require_setup_admission("revit-drive", 5)
            self.assertEqual(reading.call_count, 3)
            self.assertEqual(sleep.call_count, 2)
            reading.side_effect = None
            reading.return_value = "HOLD late"
            stack.enter_context(patch.object(a.time, "time", side_effect=[0, 0, 400]))
            with self.assertRaises(SystemExit) as stop:
                a.require_setup_admission("revit-drive", 5)
            self.assertEqual(stop.exception.code, "HOLD late")

    def test_host_only_reads_the_browser_floor(self):
        with ExitStack() as stack:
            barriers(stack)
            command = stack.enter_context(patch.object(a.subprocess, "run", return_value=machine_result(
                0, '{"verdict":"ADMIT","kind":"revit-drive"}')))
            with self.assertRaises(SystemExit):  # an ADMIT for another kind is a refusal
                a.setup("guard", ["--host-only"])
            self.assertEqual(command.call_args.args[0][-2], "browser")

    def test_admit_zero_reaches_setup(self):
        for args in ([], ["--web"], ["--installed"]):
            with self.subTest(args=args), ExitStack() as stack:
                barriers(stack)
                stack.enter_context(patch.object(a.subprocess, "run", return_value=machine_result(
                    0, '{"verdict":"ADMIT","kind":"revit-drive"}')))
                with self.assertRaises(Acquisition):
                    a.setup("guard", args)

    def test_failed_frozen_install_stops_source_setup_before_acquisition(self):
        with tempfile.TemporaryDirectory() as directory, ExitStack() as stack:
            root = Path(directory) / "run"
            barriers(stack)
            stack.enter_context(patch.object(a, "require_setup_admission"))
            stack.enter_context(patch.object(a, "run_dir", return_value=root))
            stack.enter_context(patch.object(a.shutil, "which", return_value="pnpm"))
            install = stack.enter_context(patch.object(
                a.subprocess, "run", return_value=subprocess.CompletedProcess([], 9),
            ))
            with self.assertRaisesRegex(SystemExit, "Frozen workspace install failed with exit 9"):
                a.setup("guard", ["--host-only"])
            install.assert_called_once_with(
                ["pnpm", "install", "--frozen-lockfile", "--prefer-offline"], cwd=a.CHECKOUT / "ts", env=None,
            )
            self.assertFalse(root.exists())

    def test_resume_is_also_gated(self):
        with tempfile.TemporaryDirectory() as directory, ExitStack() as stack:
            root = Path(directory)
            (root / "run.json").write_text(json.dumps({"host": {"launcher": 123}, "sessions": []}))
            barriers(stack)
            stack.enter_context(patch.object(a, "run_dir", return_value=root))
            owner = stack.enter_context(patch.object(a, "owner_home", return_value=root))
            command = stack.enter_context(patch.object(a.subprocess, "run", return_value=machine_result()))
            with self.assertRaises(SystemExit):
                a.setup("resume", [])
            owner.assert_not_called()
            command.return_value = machine_result(0, '{"verdict":"ADMIT","kind":"revit-drive"}')
            stack.enter_context(patch.object(a, "log"))
            adopt = stack.enter_context(patch.object(a, "adopt_host"))
            session = stack.enter_context(patch.object(a, "dev_session"))
            a.setup("resume", [])
            adopt.assert_called_once()
            session.assert_called_once()

    def test_help_bypasses_admission_and_sdk_help_is_forwarded(self):
        with ExitStack() as stack:
            barriers(stack)
            command = stack.enter_context(patch.object(a.subprocess, "run", side_effect=trapped))
            stack.enter_context(patch("builtins.print"))
            for args in (["--help"], ["setup", "--help"], ["setup", "-h"]):
                a.main(args)
            sdk = stack.enter_context(patch.object(a, "sdk"))
            a.main(["sdk", "guard", "guide", "session", "--help"])
            sdk.assert_called_once_with("guard", "guide", ["session", "--help"])
            command.assert_not_called()

    def test_imports_without_localappdata(self):
        env = {k: v for k, v in os.environ.items() if k != "LOCALAPPDATA"}
        probe = f"import sys; sys.path.insert(0, {str(Path(__file__).resolve().parent)!r}); import acceptance; print(acceptance.LOCAL)"
        result = subprocess.run([sys.executable, "-c", probe], capture_output=True, text=True, env=env, timeout=20)
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(Path(result.stdout.strip()), Path.home() / "AppData" / "Local" / "Positive Energy" / "Pe.Tools")

    def test_needs_exit_5_passes_through_unchanged_before_acquisition(self):
        line = ('NEEDS {"capability": "windows-desk", "ref": "deadbeef", '
                '"argv": ["python", ".agents/skills/execute/machine.py", "admit", "revit-drive", "--json"]}')
        with tempfile.TemporaryDirectory() as directory, ExitStack() as stack:
            barriers(stack)
            stack.enter_context(patch.object(a, "run_dir", return_value=Path(directory)))
            sleep = stack.enter_context(patch.object(a.time, "sleep"))
            command = stack.enter_context(patch.object(
                a.subprocess, "run", return_value=subprocess.CompletedProcess([], 5, line + "\n", "NEEDS carries HEAD only\n")))
            out, err = io.StringIO(), io.StringIO()
            with redirect_stdout(out), redirect_stderr(err), self.assertRaises(SystemExit) as stop:
                a.main(["setup", "guard", "--wait-admission", "5"])
            self.assertEqual(stop.exception.code, 5)
            self.assertEqual(out.getvalue(), line + "\n")  # byte-for-byte, nothing else on stdout
            self.assertIn("NEEDS carries HEAD only", err.getvalue())
            self.assertEqual((command.call_count, sleep.call_count), (1, 0))  # no HOLD retry loop

    def test_malformed_exit_5_stays_a_hold(self):
        for bad in ("", "not needs", "NEEDS {broken}", "NEEDS []", 'NEEDS {"capability": "linux"}',
                    'NEEDS {"capability": "a", "ref": "r", "argv": []}\nNEEDS {"capability": "b", "ref": "r", "argv": []}'):
            with self.subTest(bad=bad), ExitStack() as stack:
                barriers(stack)
                stack.enter_context(patch.object(a.subprocess, "run", return_value=subprocess.CompletedProcess([], 5, bad, "")))
                with self.assertRaises(SystemExit) as stop:
                    a.setup("guard", [])
                self.assertIsInstance(stop.exception.code, str)
                self.assertIn("HOLD", stop.exception.code)

    def test_docstring_states_what_a_dispatched_needs_promises(self):
        self.assertIn("remote preflight", a.__doc__)
        self.assertIn("does not run setup", a.__doc__)

    def test_outer_shell_pipeline_cannot_bypass_internal_hold(self):
        if sys.platform == "win32":
            script = str(Path(__file__).resolve()).replace("'", "''")
            python = sys.executable.replace("'", "''")
            command = ["powershell", "-NoProfile", "-NonInteractive", "-Command",
                       f"& '{python}' '{script}' --hold-probe | Select-Object -First 1; exit 0"]
        else:
            command = ["sh", "-c", f"{shlex.quote(sys.executable)} {shlex.quote(str(Path(__file__).resolve()))} --hold-probe | head -n 1; exit 0"]
        result = subprocess.run(command, capture_output=True, text=True, timeout=20)
        self.assertEqual(result.returncode, 0)  # shell exit status deliberately hides the setup refusal
        self.assertIn("HOLD", result.stderr)
        self.assertNotIn("ACQUISITION", result.stdout + result.stderr)

    @unittest.skipUnless(sys.platform == "win32", "Windows admission process tree")
    def test_timeout_reaps_real_discovery_child(self):
        # Run the real diagnostic; only its CIM argv and physical-memory reading are fixtures.
        import time
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            machine = root / ".agents/skills/execute/machine.py"
            machine.parent.mkdir(parents=True)
            pidfile = root / "child.pid"
            source = a.CHECKOUT / ".agents/skills/execute/machine.py"
            child = "import os,time,pathlib; pathlib.Path(" + repr(str(pidfile)) + ").write_text(str(os.getpid())); time.sleep(30)"
            machine.write_text(
                "import sys,subprocess,importlib.util\n"
                f"sys.path.insert(0,{str(source.parent)!r})\n"
                f"spec=importlib.util.spec_from_file_location('exact_machine',{str(source)!r})\n"
                "m=importlib.util.module_from_spec(spec); spec.loader.exec_module(m)\n"
                "real_run=subprocess.run\n"
                "def discovery(argv,*args,**kwargs):\n"
                " assert argv[0]=='powershell',argv\n"
                f" return real_run([sys.executable,'-c',{child!r}],*args,**kwargs)\n"
                "m.subprocess.run=discovery\nm.free_gib=lambda:(30,64)\nsys.exit(m.main())\n",
                encoding="utf8",
            )
            driver = root / "driver.py"
            driver.write_text(
                f"import sys,pathlib\nsys.path.insert(0,{str(Path(a.__file__).parent)!r})\n"
                f"import acceptance as a\na.CHECKOUT=pathlib.Path({str(root)!r})\n"
                "a.owner_home=lambda: (_ for _ in ()).throw(AssertionError('ACQUISITION'))\n"
                "a.setup('timeout',[])\n", encoding="utf8",
            )
            k = ctypes.WinDLL("kernel32", use_last_error=True)
            k.OpenProcess.argtypes = [ctypes.c_ulong, ctypes.c_int, ctypes.c_ulong]
            k.OpenProcess.restype = ctypes.c_void_p
            k.WaitForSingleObject.argtypes = [ctypes.c_void_p, ctypes.c_ulong]
            k.TerminateProcess.argtypes = [ctypes.c_void_p, ctypes.c_uint]
            k.CloseHandle.argtypes = [ctypes.c_void_p]
            process = subprocess.Popen([sys.executable, str(driver)], stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True)
            handle = None
            try:
                deadline = time.monotonic() + 5
                while not pidfile.exists() and process.poll() is None and time.monotonic() < deadline:
                    time.sleep(.02)
                self.assertTrue(pidfile.exists(), "diagnostic must actually spawn its discovery child")
                handle = k.OpenProcess(0x100000 | 1, False, int(pidfile.read_text()))
                self.assertTrue(handle)
                stdout, stderr = process.communicate(timeout=12)
                self.assertNotEqual(process.returncode, 0)
                self.assertIn("HOLD", stderr)
                self.assertNotIn("ACQUISITION", stdout + stderr)
                self.assertEqual(k.WaitForSingleObject(handle, 2000), 0, "discovery child survived refusal")
            finally:
                if process.poll() is None:
                    process.kill()
                    process.communicate(timeout=5)
                if handle:
                    if k.WaitForSingleObject(handle, 0) != 0:
                        k.TerminateProcess(handle, 1)
                        k.WaitForSingleObject(handle, 5000)
                    k.CloseHandle(handle)


if __name__ == "__main__":
    if "--hold-probe" in sys.argv:
        with tempfile.TemporaryDirectory() as directory, ExitStack() as stack:
            barriers(stack)
            stack.enter_context(patch.object(a, "run_dir", return_value=Path(directory)))
            stack.enter_context(patch.object(a.subprocess, "run", return_value=machine_result()))
            a.main(["setup", "guard"])
    else:
        unittest.main(verbosity=2)
