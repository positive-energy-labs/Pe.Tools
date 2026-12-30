"""Help must never inspect, admit or stop work; run arguments stay literal; a missing capability is one NEEDS line."""
import json
import os
import subprocess
import tempfile
import sys
import types
import unittest
from pathlib import Path
from unittest.mock import Mock, patch

sys.path.insert(0, str(Path(__file__).resolve().parent))
import machine


class HelpTests(unittest.TestCase):
    def test_help_has_no_machine_actions(self):
        for args in (["--help"], ["-h"], ["admit", "--help"], ["prune", "--help"],
                     ["who", "--json", "--help"], ["stop", "--help"]):
            with self.subTest(args=args), patch.object(sys, "argv", ["machine.py", *args]), \
                    patch("builtins.print") as output:
                with patch.multiple(machine, **{name: Mock(side_effect=AssertionError(name))
                                              for name in ("safe_admit", "who", "stop", "prune", "processes")}):
                    self.assertEqual(machine.main(), 0)
                output.assert_called_once_with(machine.__doc__)

    def test_run_forwards_child_help(self):
        run = Mock(return_value=23)
        args = ["codegen", "--", "owned-command", "--help"]
        with patch.object(sys, "argv", ["machine.py", "run", "--here", *args]), \
                patch.dict(sys.modules, {"reservation": types.SimpleNamespace(run=run)}):
            self.assertEqual(machine.main(), 23)
        run.assert_called_once_with(args)


class NeedsTests(unittest.TestCase):
    def main(self, *args, capable=False, env=None):
        with patch.object(sys, "argv", ["machine.py", *args]), patch.dict(machine.os.environ, env or {}), \
                patch.object(machine, "has_capability", return_value=capable), \
                patch.object(machine, "head_ref", return_value="abc123"), patch("builtins.print") as output, \
                patch.multiple(machine, **{name: Mock(side_effect=AssertionError(name)) for name in ("safe_admit", "processes")}):
            code = machine.main()
        lines = [call.args[0] for call in output.call_args_list]
        return code, lines

    def request(self, lines):
        self.assertEqual(len(lines), 1, lines)
        self.assertTrue(lines[0].startswith("NEEDS "), lines)
        return json.loads(lines[0][len("NEEDS "):])

    def test_revit_kinds_on_a_host_without_windows_desk_emit_one_needs_line(self):
        for args in (["admit", "revit-test"], ["revit-drive", "--json"], ["admit", "--need", "windows-desk", "light"],
                     ["admit", "--need", "windows", "light"],
                     ["run", "revit-test", "--", "pe-sdk", "test"]):
            with self.subTest(args=args):
                code, lines = self.main(*args)
                self.assertEqual(code, machine.NEEDS_EXIT)
                self.assertEqual(self.request(lines), {"capability": "windows" if "windows" in args else "windows-desk", "ref": "abc123",
                                                       "argv": ["python", ".agents/skills/execute/machine.py", *args]})

    @unittest.skipIf(os.name == "nt", "Windows can run the request locally")
    def test_dispatch_requires_a_clean_commit(self):
        with tempfile.TemporaryDirectory() as tmp:
            def git(*args):
                return subprocess.check_output(["git", *args], cwd=tmp, text=True).strip()

            def request():
                return subprocess.run([sys.executable, machine.__file__, "admit", "revit-test"],
                                      env={**os.environ, "GIT_WORK_TREE": tmp, "GIT_DIR": str(Path(tmp) / ".git")},
                                      capture_output=True, text=True)

            git("init", "-q")
            self.assertEqual(request().returncode, 4)
            git("-c", "user.name=Test", "-c", "user.email=test@example.com",
                "commit", "--allow-empty", "--no-gpg-sign", "-qm", "base")
            result = request()
            self.assertEqual(result.returncode, 5)
            self.assertEqual(self.request(result.stdout.splitlines())["ref"], git("rev-parse", "HEAD"))
            (Path(tmp) / "new").write_text("local")
            for staged in (False, True):
                if staged:
                    git("add", "new")
                result = request()
                self.assertEqual((result.returncode, result.stdout), (4, ""))
                self.assertIn("Commit your changes", result.stderr)

    def test_appliance_sends_suite_and_codegen_out_unless_here(self):
        code, lines = self.main("run", "suite", "--", "pnpm", "verify", env={"PE_HOST_ROLE": "appliance"}, capable=True)
        self.assertEqual((code, self.request(lines)["capability"]), (machine.NEEDS_EXIT, "linux"))
        run = Mock(return_value=0)
        with patch.dict(sys.modules, {"reservation": types.SimpleNamespace(run=run)}):
            code, lines = self.main("run", "--here", "codegen", "--", "x", env={"PE_HOST_ROLE": "appliance"}, capable=True)
        self.assertEqual((code, lines), (0, []))
        run.assert_called_once_with(["codegen", "--", "x"])

    def test_unknown_capability_is_a_usage_error(self):
        code, lines = self.main("admit", "--need", "gpu", "light")
        self.assertEqual(code, 2)
        self.assertIn("unknown capability gpu", str(lines[0]))


class ClassifyAndNeedTests(unittest.TestCase):
    def test_protected_procs_override_classification(self):
        with patch.dict(machine.os.environ, {"PE_PROTECTED_PROCS": "browserx, \\appdock\\"}):
            self.assertEqual(machine.classify("chrome", r'"C:\Program Files\BrowserX\chrome.exe" --type=renderer'), ("protected", False))
            self.assertEqual(machine.classify("browserx", ""), ("protected", False))
            self.assertEqual(machine.classify("node", r"C:\Tools\AppDock\node.exe"), ("protected", False))
            self.assertEqual(machine.classify("chrome", r'"C:\Program Files\Google\Chrome\Application\chrome.exe"'), ("bystander", True))

    def test_classify_process_kinds(self):
        self.assertEqual(machine.classify("chrome", r'"C:\Program Files\Google\Chrome\Application\chrome.exe" --remote-debugging-port=0'), ("agent-browser", True))
        self.assertEqual(machine.classify("chrome", r'"C:\Program Files\Google\Chrome\Application\chrome.exe"'), ("bystander", True))
        self.assertEqual(machine.classify("chatgpt", ""), ("bystander", True))
        self.assertEqual(machine.classify("zed", ""), ("editor", True))
        self.assertFalse(machine.classify("revit", "")[1])
        self.assertFalse(machine.classify("claude", "")[1])
        self.assertEqual(machine.classify("svchost", ""), ("other", False))

    def test_take_need_parses_before_separator(self):
        self.assertEqual(machine.take_need(["admit", "--need", "linux", "--json"]), ("linux", ["admit", "--json"]))
        self.assertEqual(machine.take_need(["suite", "--need=windows-desk", "--", "x", "--need", "y"]), ("windows-desk", ["suite", "--", "x", "--need", "y"]))


if __name__ == "__main__":
    unittest.main()
