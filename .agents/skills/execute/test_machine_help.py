"""Help must never inspect, admit or stop work; run arguments stay literal; a missing capability is one NEEDS line."""
import json
import sys
import types
import unittest
from pathlib import Path
from unittest.mock import Mock, patch

sys.path.insert(0, str(Path(__file__).resolve().parent))
import machine
import reservation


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

    def test_cap_local_workers_bounds_vitest_and_sets_env(self):
        with (patch.object(reservation, "host_cpus", return_value=16),
              patch.object(reservation, "host_mem_gib", return_value=62),
              patch.object(reservation, "read_linux_cpu_psi", return_value=(0.0, 0.0)),
              patch.object(reservation, "read_loadavg", return_value=(0.0, 0.0, 0.0)),
              patch.object(reservation, "held_slots", return_value=[])):
            cmd, env = reservation.cap_local_workers(["vp.exe", "test", "run"], {})
        self.assertEqual(cmd, ["vp.exe", "test", "run", "--maxWorkers=8"])
        self.assertEqual(env["PE_LOCAL_MAX_WORKERS"], "8")

        explicit, _ = reservation.cap_local_workers(["vp", "test", "run", "--maxWorkers=2"], {"PE_LOCAL_MAX_WORKERS": "3"})
        self.assertEqual(explicit, ["vp", "test", "run", "--maxWorkers=2"])

        disabled, env0 = reservation.cap_local_workers(["vp", "test", "run"], {"PE_LOCAL_MAX_WORKERS": "0"})
        self.assertEqual(disabled, ["vp", "test", "run"])
        self.assertEqual(env0["PE_LOCAL_MAX_WORKERS"], "0")

        # package-manager wrappers get no flag, only the exported cap their Vite config reads
        wrapped, env6 = reservation.cap_local_workers(["pnpm", "verify"], {"PE_LOCAL_MAX_WORKERS": "6"})
        self.assertEqual((wrapped, env6["PE_LOCAL_MAX_WORKERS"]), (["pnpm", "verify"], "6"))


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
                     ["run", "revit-test", "--", "pe-revit", "test"]):
            with self.subTest(args=args):
                code, lines = self.main(*args)
                self.assertEqual(code, machine.NEEDS_EXIT)
                self.assertEqual(self.request(lines), {"capability": "windows-desk", "ref": "abc123",
                                                       "argv": ["python", ".agents/skills/execute/machine.py", *args]})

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


if __name__ == "__main__":
    unittest.main()
