"""verify.ts's TLA+ skip rule and the shared worker-count grammar, on a tiny git fixture. Linux, macOS and Windows."""
import json
import os
import shutil
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
NODE = shutil.which("node")


def node(script: str, cwd: Path, env: dict | None = None) -> object:
    done = subprocess.run([NODE, "--input-type=module", "-e", script], cwd=cwd, capture_output=True,
                          text=True, timeout=60, env={**os.environ, **(env or {})})
    if done.returncode:
        raise AssertionError(done.stderr)
    return json.loads(done.stdout)


def git(cwd: Path, *args: str) -> None:
    subprocess.run(["git", "-c", "user.name=t", "-c", "user.email=t@example.invalid", *args],
                   cwd=cwd, check=True, capture_output=True)


@unittest.skipUnless(NODE, "node is not on PATH")
class ModelCheckSkip(unittest.TestCase):
    def setUp(self):
        self.repo = Path(tempfile.mkdtemp(prefix="pe-model-checks-"))
        self.addCleanup(shutil.rmtree, self.repo, ignore_errors=True)
        (self.repo / "ts/scripts").mkdir(parents=True)
        shutil.copy2(ROOT / "ts/scripts/model-check-inputs.ts", self.repo / "ts/scripts/model-check-inputs.ts")
        for name, text in {"ts/tools/kernel-tla/models/A.tla": "a", "ts/tools/host-world/models/B.tla": "b",
                           "ts/scripts/verify.ts": "", "global.json": "{}", "mise.toml": "",
                           ".gitignore": ".artifacts/\n"}.items():
            (self.repo / name).parent.mkdir(parents=True, exist_ok=True)
            (self.repo / name).write_text(text, encoding="utf-8")
        git(self.repo, "init", "-q", "-b", "work")
        git(self.repo, "add", "-A")
        git(self.repo, "commit", "-q", "-m", "fixture")

    def decide(self, argv=(), env=None, record=False):
        script = ("import * as m from './ts/scripts/model-check-inputs.ts';"
                  + ("m.recordModelCheckPass(m.modelCheckWorktreeHash());" if record else "")
                  + f"console.log(JSON.stringify(m.modelCheckDecision({json.dumps(list(argv))}, {json.dumps(env or {})})));")
        return node(script, self.repo)

    def test_a_recorded_pass_skips_until_an_input_changes(self):
        self.assertTrue(self.decide()["run"])  # no origin/main and no pass: runs
        skipped = self.decide(record=True)
        self.assertFalse(skipped["run"])
        self.assertIn("last passed", skipped["reason"])
        self.assertFalse(self.decide()["run"])  # the record persists in the checkout
        self.assertEqual(sorted(p.name for p in (self.repo / ".artifacts/model-checks").iterdir()), ["passed-input.sha"])

        model = self.repo / "ts/tools/kernel-tla/models/A.tla"
        model.write_text("a edited", encoding="utf-8")  # uncommitted edit
        self.assertTrue(self.decide()["run"])
        model.write_text("a", encoding="utf-8")
        self.assertFalse(self.decide()["run"])
        (self.repo / "ts/tools/host-world/models/C.tla").write_text("c", encoding="utf-8")  # untracked input
        self.assertTrue(self.decide()["run"])
        (self.repo / "ts/tools/host-world/models/C.tla").unlink()
        (self.repo / "unrelated.txt").write_text("x", encoding="utf-8")  # not an input
        self.assertFalse(self.decide()["run"])

    def test_force_and_ci_ignore_the_local_record(self):
        self.decide(record=True)
        self.assertEqual(self.decide(["--model-checks"])["reason"], "--model-checks")
        self.assertTrue(self.decide(env={"CI": "1"})["run"])
        committed = node("import * as m from './ts/scripts/model-check-inputs.ts'; console.log(JSON.stringify(m.modelCheckInputHash()))", self.repo)
        self.assertFalse(self.decide(env={"CI": "1", "PE_MODEL_CHECKS_PASSED": committed})["run"])
        git(self.repo, "checkout", "-q", "-b", "candidate/x")
        self.assertTrue(self.decide()["run"])


@unittest.skipUnless(NODE, "node is not on PATH")
class WorkerGrammar(unittest.TestCase):
    def read(self, fn, env):
        return node(f"import * as w from './ts/tests/local-workers.ts'; console.log(JSON.stringify(w.{fn}({json.dumps(env)}) ?? null))", ROOT)

    def test_vitest_cap(self):
        cases = [({}, {"maxWorkers": 4}), ({"PE_LOCAL_MAX_WORKERS": "3"}, {"maxWorkers": 3}),
                 ({"PE_LOCAL_MAX_WORKERS": " 3 "}, {"maxWorkers": 3}), ({"PE_LOCAL_MAX_WORKERS": "0"}, {}),
                 ({"PE_LOCAL_MAX_WORKERS": "3e0"}, {"maxWorkers": 4}), ({"PE_LOCAL_MAX_WORKERS": "-2"}, {"maxWorkers": 4}),
                 ({"PE_LOCAL_MAX_WORKERS": "3", "CI": "1"}, {})]
        for env, expected in cases:
            with self.subTest(env=env):
                self.assertEqual(self.read("localMaxWorkers", env), expected)

    def test_tlc_workers(self):
        default = min(24, os.cpu_count() or 1)
        cases = [({}, default), ({"PE_LOCAL_MAX_WORKERS": "3"}, 3), ({"PE_LOCAL_MAX_WORKERS": "40"}, 40),
                 ({"PE_LOCAL_MAX_WORKERS": "0"}, default), ({"PE_LOCAL_MAX_WORKERS": "2.5"}, default),
                 ({"PE_TLA_WORKERS": "5", "PE_LOCAL_MAX_WORKERS": "3"}, 5)]
        for env, expected in cases:
            with self.subTest(env=env):
                if not env and hasattr(os, "sched_getaffinity"):
                    expected = min(24, len(os.sched_getaffinity(0)))
                self.assertEqual(self.read("tlcWorkers", env), expected)
        for bad in ("0", "x", "1.5"):
            with self.subTest(PE_TLA_WORKERS=bad), self.assertRaises(AssertionError):
                self.read("tlcWorkers", {"PE_TLA_WORKERS": bad})


if __name__ == "__main__":
    unittest.main(verbosity=2)
