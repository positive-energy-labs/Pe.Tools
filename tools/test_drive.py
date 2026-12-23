"""drive.py against real processes: it stops at the first failure, says why, and exits 1. No Revit; one real Host."""
import json, re, shutil, subprocess, sys, tempfile, unittest, uuid
from pathlib import Path

import acceptance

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

    def test_a_fault_between_steps_and_an_empty_drive_fail(self):
        done, verdict = self.drive("d.check('good', True)", "{'key': 1}['documentKey']")
        self.assertEqual((done.returncode, verdict["failure"]), (1, "after step 1 (good): KeyError: 'documentKey'"))
        self.assertEqual(self.drive("pass")[1]["failure"], "no step ran")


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
