"""Small foreground-launch fixtures. Every command uses private reservation state."""
import json
import os
from pathlib import Path
import shutil
import signal
import subprocess
import sys
import tempfile
import time
import unittest

import reservation as R

HERE = Path(__file__).resolve().parent
ROOT = HERE.parents[2]
PYTHON = sys.executable
RESERVATION = HERE / "reservation.py"
LAUNCH = ROOT / "ts/scripts/launch.ts"
NODE = shutil.which("node")
VP = ROOT / "ts/node_modules/.bin/vp"
PRINT_GRANT = (
    "import os; print(os.getenv('PE_HEAVY_GRANT', 'none'), "
    "os.getenv('PE_LOCAL_MAX_WORKERS', 'none'), os.getenv('CI', 'local'))"
)
HOLD = """\
import os, sys, time
from pathlib import Path
ready, release, finished = map(Path, sys.argv[1:4])
ready.write_text(os.environ.get("PE_HEAVY_GRANT", "none"))
until = time.monotonic() + 12
while not release.exists() and time.monotonic() < until:
    time.sleep(.02)
finished.touch()
"""


def wait_for(predicate, seconds=6):
    deadline = time.monotonic() + seconds
    while time.monotonic() < deadline:
        if predicate():
            return True
        time.sleep(.02)
    return False


class SizingTests(unittest.TestCase):
    def test_worker_count_grammar(self):
        for text, count in ((" 03 ", 3), ("0", 0), ("3e0", None), ("²", None),
                            ("9007199254740991", 9007199254740991), ("9007199254740992", None)):
            self.assertEqual(R.decimal(text), count)

    def test_pressure_uses_larger_psi_window_then_load_average(self):
        def linux(psi):
            return R.pressure_scale(platform="linux", cpus=16, psi=psi, loadavg=None)

        self.assertEqual(linux((5, 2)), 1.0)
        self.assertEqual(linux((3, 25)), .625)
        self.assertEqual(linux((58, 40)), .25)
        self.assertEqual(linux(None), 1.0)
        self.assertEqual(R.pressure_scale(platform="darwin", cpus=8, loadavg=(8, 4, 1)), .625)


@unittest.skipIf(os.name == "nt", "the cooperative slot pool uses POSIX flock")
class LaunchTests(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory(prefix="pe-admission-")
        self.addCleanup(temp.cleanup)
        self.scratch = Path(temp.name).resolve()
        self.home = self.scratch / "pool"
        self.env = {**os.environ, "PE_HEAVY_HOME": str(self.home),
                    "PE_RESERVATION_HOME": str(self.scratch / "reservation"),
                    "PE_MACHINE_RESERVATION_HOME": str(self.scratch / "reservation"),
                    "PE_HEAVY_SLOTS": "1", "PE_LOCAL_MAX_WORKERS": "2", "PE_HEAVY_WAIT": "0"}
        for name in ("CI", "PE_HEAVY_GRANT", "PE_HEAVY_DEPTH", "PE_HEAVY"):
            self.env.pop(name, None)
        self.release = self.scratch / "release"
        self.procs = []
        self.addCleanup(self.reap)

    def reap(self):
        self.release.touch()
        for proc in self.procs:
            try:
                proc.communicate(timeout=6)
            except subprocess.TimeoutExpired:
                proc.kill()
                proc.communicate(timeout=6)

    def command(self, *args, label="test", options=()):
        return [PYTHON, str(RESERVATION), "run", label, *options, "--", *args]

    def run_command(self, command, *, env=None, cwd=None):
        return subprocess.run(command, env=env or self.env, cwd=cwd,
                              capture_output=True, text=True, timeout=15)

    def start(self, command, *, env=None):
        proc = subprocess.Popen(command, env=env or self.env, stdout=subprocess.PIPE,
                                stderr=subprocess.PIPE, text=True)
        self.procs.append(proc)
        return proc

    def launch(self, *args, env=None, label="test", options=()):
        return self.run_command(self.command(*args, label=label, options=options), env=env)

    def occupant(self, name):
        return self.scratch / f"{name}.ready", self.release, self.scratch / f"{name}.finished"

    def read_slot(self, index=0):
        with R.pool_transaction(self.home):
            return R.slot_holder(R.slot_file(self.home, index))

    def test_wait_zero_reports_holders_and_later_overrides_cannot_resize_pool(self):
        ready, *rest = self.occupant("verify")
        first = self.start(self.command(PYTHON, "-c", HOLD, ready, *rest, label="verify"))
        self.assertTrue(wait_for(ready.is_file))
        start = time.monotonic()
        result = self.launch(PYTHON, "-c", "raise SystemExit(99)",
                             env={**self.env, "PE_HEAVY_SLOTS": "4", "PE_LOCAL_MAX_WORKERS": "8"},
                             label="setup")
        self.assertEqual(result.returncode, 3, result.stderr)
        self.assertIn("PE_HEAVY_WAIT/--wait=0s expired; heavy slots held by verify", result.stderr)
        self.assertLess(time.monotonic() - start, 2)
        self.assertEqual(json.loads((self.home / "pool.json").read_text()), [1, 2])
        self.assertEqual(self.read_slot()["pid"], first.pid)
        self.assertIn(f"(pid {first.pid}, held ", result.stderr)
        self.assertIn("PE_HEAVY=off bypasses admission", result.stderr)
        status = self.run_command([PYTHON, str(RESERVATION), "status"])
        self.assertEqual(status.returncode, 0, status.stderr)
        self.assertIn("1/1 slots held, worker budget 2", status.stdout)
        self.assertIn(f"slot 0: verify (pid {first.pid}", status.stdout)
        self.assertEqual(self.launch(PYTHON, "-c", "pass", options=("--wait", "nan")).returncode, 3)

    def test_status_never_initialises_and_corrupt_pool_holds(self):
        status = self.run_command([PYTHON, str(RESERVATION), "status"])
        self.assertEqual(status.returncode, 0, status.stderr)
        self.assertIn("not initialised", status.stdout)
        self.assertFalse(self.home.exists())
        self.home.mkdir(mode=0o700)
        for bad in ("[1]", "[0, 2]", '["1", 2]', "[1, 2.5]", "{}", "not json"):
            (self.home / "pool.json").write_text(bad)
            result = self.launch(PYTHON, "-c", "raise SystemExit(99)")
            self.assertEqual(result.returncode, 3, (bad, result.stderr))
            self.assertIn("HOLD:", result.stderr)

    def test_concurrent_arrivals_stay_inside_budget_or_one_worker_floor(self):
        for budget in (6, 2):
            with self.subTest(budget=budget):
                self.home = self.scratch / f"pool-{budget}"
                self.release.unlink(missing_ok=True)
                env = {**self.env, "PE_HEAVY_HOME": str(self.home), "PE_HEAVY_SLOTS": "3",
                       "PE_LOCAL_MAX_WORKERS": str(budget), "PE_HEAVY_WAIT": "2"}
                paths = [self.occupant(f"{budget}-{i}") for i in range(3)]
                procs = [self.start(self.command(PYTHON, "-c", HOLD, *files), env=env) for files in paths]
                self.assertTrue(wait_for(lambda: all(files[0].is_file() for files in paths)))
                grants = [self.read_slot(i)["workers"] for i in range(3)]
                self.assertLessEqual(sum(grants), max(budget, 3))
                if budget == 2:
                    self.assertEqual(grants, [1, 1, 1])
                self.release.touch()
                for proc in procs:
                    self.assertEqual(proc.wait(timeout=6), 0)

    def test_grant_validation_waits_for_turnover_to_publish(self):
        old = self.launch(PYTHON, "-c", PRINT_GRANT).stdout.split()[0]
        stamping = self.scratch / "stamping"
        publish = self.scratch / "publish"
        self.addCleanup(publish.touch)
        ready, *rest = self.occupant("new")
        # pressure_scale runs after taking the slot flock and before writing its new nonce.
        stalled = f"""\
import sys, time
from pathlib import Path
sys.path.insert(0, {str(HERE)!r})
import reservation
def pressure():
    Path({str(stamping)!r}).touch()
    until = time.monotonic() + 8
    while not Path({str(publish)!r}).exists() and time.monotonic() < until:
        time.sleep(.02)
    return 1
reservation.pressure_scale = pressure
sys.exit(reservation.launch(sys.argv[1:], __import__("os").getppid()))
"""
        next_up = [PYTHON, "-c", stalled, *self.command(PYTHON, "-c", HOLD, ready, *rest)[3:]]
        self.start(next_up)
        self.assertTrue(wait_for(stamping.is_file))
        self.assertEqual(json.loads(R.slot_file(self.home, 0).read_bytes())["nonce"], old.split(":")[-1])
        checker = self.start(self.command(PYTHON, "-c", "raise SystemExit(99)"),
                             env={**self.env, "PE_HEAVY_GRANT": old})
        with self.assertRaises(subprocess.TimeoutExpired):
            checker.wait(timeout=.25)
        publish.touch()
        _, error = checker.communicate(timeout=6)
        self.assertEqual(checker.returncode, 3, error)
        self.assertIn("stale PE_HEAVY_GRANT", error)
        self.assertTrue(wait_for(ready.is_file))
        self.assertNotEqual(old, ready.read_text())

    def test_detached_child_survives_without_holding_slot(self):
        ready, *rest = self.occupant("detached")
        detached = """\
import subprocess, sys, time
from pathlib import Path
subprocess.Popen([sys.executable, "-c", *sys.argv[1:]], start_new_session=True,
                 close_fds=False, stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL,
                 stderr=subprocess.DEVNULL)
until = time.monotonic() + 5
while not Path(sys.argv[2]).exists() and time.monotonic() < until:
    time.sleep(.02)
"""
        result = self.launch(PYTHON, "-c", detached, HOLD, ready, *rest)
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertTrue(ready.is_file())
        self.assertFalse(rest[-1].exists())
        self.assertEqual(self.launch(PYTHON, "-c", "pass").returncode, 0)
        self.release.touch()
        self.assertTrue(wait_for(rest[-1].is_file))

    def test_killing_supervisor_frees_slot_while_its_child_is_alive(self):
        ready, *rest = self.occupant("orphaned")
        supervisor = self.start(self.command(PYTHON, "-c", HOLD, ready, *rest))
        self.assertTrue(wait_for(ready.is_file))
        supervisor.kill()
        self.assertEqual(supervisor.wait(timeout=6), -signal.SIGKILL)
        self.assertFalse(rest[-1].exists())
        self.assertEqual(self.launch(PYTHON, "-c", "pass").returncode, 0)
        self.release.touch()
        self.assertTrue(wait_for(rest[-1].is_file))

    def test_symlink_namespace_and_nested_grant(self):
        self.home.mkdir()
        link = self.scratch / "alias"
        link.symlink_to(self.home, target_is_directory=True)
        nested = [str(arg) for arg in self.command(PYTHON, "-c", PRINT_GRANT, label="gate")]
        script = f"""\
import os, subprocess, sys
print(os.environ["PE_HEAVY_HOME"], flush=True)
{PRINT_GRANT}
sys.stdout.flush()
sys.exit(subprocess.call({nested!r}))
"""
        result = self.launch(PYTHON, "-c", script, env={**self.env, "PE_HEAVY_HOME": str(link)})
        self.assertEqual(result.returncode, 0, result.stderr)
        path, outer, inner = result.stdout.splitlines()
        self.assertEqual(str(self.home), path)
        self.assertEqual(outer, inner)
        self.assertRegex(outer, r"^0:[0-9]+:[0-9a-f]{32} [12] local$")

    def test_explicit_recursive_launch_stops_at_depth_limit(self):
        script = self.scratch / "recursive.py"
        command = [str(arg) for arg in self.command(PYTHON, script)]
        script.write_text(f"import os\nos.execv({PYTHON!r}, {command!r})\n")
        result = self.run_command(command)
        self.assertEqual(result.returncode, 3, result.stderr)
        self.assertIn("nested heavy launches", result.stderr)

    def test_slot_rows_keep_only_private_admission_metadata(self):
        ready, *rest = self.occupant("private")
        self.start(self.command(PYTHON, "-c", HOLD, ready, *rest, "irrelevant-secret"))
        self.assertTrue(wait_for(ready.is_file))
        state = self.read_slot()
        self.assertEqual(set(state), {"label", "nonce", "workers", "checkout", "pid", "since"})
        self.assertRegex(state["checkout"], "^[0-9a-f]{12}$")
        for path in self.home.iterdir():
            self.assertEqual(path.stat().st_mode & 0o777, 0o600)
            self.assertNotIn("irrelevant-secret", path.read_text())

    def test_python_bypass_keeps_local_policy(self):
        ready, *rest = self.occupant("busy")
        self.start(self.command(PYTHON, "-c", HOLD, ready, *rest, label="verify"))
        self.assertTrue(wait_for(ready.is_file))
        result = self.launch(PYTHON, "-c", PRINT_GRANT, label="setup",
                             env={**self.env, "PE_HEAVY": "off"})
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(result.stdout.strip(), "none 2 local")

    def test_child_signal_exit_codes(self):
        for sig in (signal.SIGINT, signal.SIGTERM, signal.SIGKILL):
            script = "import os, signal; signal.signal(signal.SIGINT, signal.SIG_DFL); " \
                     f"os.kill(os.getpid(), {sig.value})"
            result = self.launch(PYTHON, "-c", script)
            self.assertEqual(result.returncode, 128 + sig, result.stderr)

    @unittest.skipUnless(NODE, "needs Node")
    def test_node_launcher_receives_and_forwards_parent_only_signals(self):
        listening = self.scratch / "listening"
        seen = self.scratch / "signal"
        worker = """\
import signal, sys, time
from pathlib import Path
def stop(sig, _):
    Path(sys.argv[2]).write_text(str(sig))
    sys.exit(0)
signal.signal(signal.SIGTERM, stop)
Path(sys.argv[1]).touch()
time.sleep(10)
"""
        first = self.start([NODE, LAUNCH, "test", "--", PYTHON, "-c", worker, listening, seen])
        self.assertTrue(wait_for(listening.is_file))
        self.assertEqual(self.read_slot()["pid"], first.pid)
        first.send_signal(signal.SIGTERM)
        self.assertEqual(first.wait(timeout=6), 128 + signal.SIGTERM)
        self.assertEqual(seen.read_text(), str(signal.SIGTERM.value))
        self.assertIsNone(self.read_slot())

    @unittest.skipUnless(NODE, "needs Node")
    def test_node_bypass_ci_watch_and_missing_python(self):
        command = [NODE, LAUNCH, "test", "--", PYTHON, "-c", PRINT_GRANT]
        for env, args, expected in (
            ({"PE_HEAVY": "off"}, [], "none 2 local"),
            ({"CI": "1"}, [], "none 2 1"),
            ({}, ["--watch"], "none 2 local"),
            ({"PATH": str(self.scratch)}, [], "none 2 local"),
        ):
            with self.subTest(env=env, args=args):
                result = self.run_command([*command, *args], env={**self.env, **env})
                self.assertEqual(result.returncode, 0, result.stderr)
                self.assertEqual(result.stdout.strip(), expected)
        self.assertFalse(self.home.exists())

    @unittest.skipUnless(NODE, "needs Node")
    def test_node_probe_times_out_and_tries_second_interpreter(self):
        # Use the actual Node binary before replacing PATH, which may contain a Node shim.
        node = subprocess.check_output([NODE, "-p", "process.execPath"], text=True).strip()
        shim = self.scratch / "python3"
        shim.write_text("#!/bin/sh\nexec /bin/sleep 15\n")
        shim.chmod(0o700)
        (self.scratch / "python").symlink_to(PYTHON)
        result = self.run_command([node, LAUNCH, "test", "--", PYTHON, "-c", PRINT_GRANT],
                                  env={**self.env, "PATH": str(self.scratch)})
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertRegex(result.stdout, r"^0:[0-9]+:[0-9a-f]{32} [12] local\n$")

    @unittest.skipUnless(NODE, "needs Node")
    def test_configs_read_safe_worker_counts_and_tlc_override_wins(self):
        module = (ROOT / "ts/tests/local-workers.ts").as_uri()
        script = f"""\
import {{ localMaxWorkers, tlcWorkers }} from {json.dumps(module)};
import {{ availableParallelism }} from "node:os";
import assert from "node:assert/strict";
const cap = process.env.PE_LOCAL_MAX_WORKERS;
assert.equal(localMaxWorkers().maxWorkers, Number(cap));
assert.equal(tlcWorkers(), Number(cap));
assert.equal(tlcWorkers({{ PE_LOCAL_MAX_WORKERS: cap, PE_TLA_WORKERS: ' 30 ' }}), 30);
assert.equal(tlcWorkers({{ PE_LOCAL_MAX_WORKERS: '0' }}), Math.min(24, availableParallelism()));
for (const value of ['0', '3e0', '1.5', '9007199254740992', '']) {{
  assert.throws(() => tlcWorkers({{ PE_TLA_WORKERS: value }}), /positive safe integer/);
}}
assert.deepEqual(localMaxWorkers({{ PE_LOCAL_MAX_WORKERS: '9007199254740992' }}), {{ maxWorkers: 4 }});
assert.deepEqual(localMaxWorkers({{ PE_LOCAL_MAX_WORKERS: '2', CI: '1' }}), {{}});
"""
        result = self.launch(NODE, "--input-type=module", "-e", script)
        self.assertEqual(result.returncode, 0, result.stderr)

    @unittest.skipUnless(NODE, "needs Node")
    def test_tlc_java_arguments_use_absolute_scratch_from_model_cwd(self):
        ts = self.scratch / "ts"
        suite = ts / "tools/kernel-tla"
        models = suite / "models"
        models.mkdir(parents=True)
        (ts / "tests").mkdir()
        for path in ("tests/local-workers.ts", "tools/kernel-tla/run-tlc.ts"):
            shutil.copyfile(ROOT / "ts" / path, ts / path)
        (models / "Tiny.cfg").touch()
        (models / "Tiny.tla").touch()
        subprocess.run(["git", "init", "-q", self.scratch], check=True)
        # The runner reads the SDK model path and Git SHA before invoking the toolchain.
        (self.scratch / "global.json").write_text('{"msbuild-sdks":{"Pe.Revit.Sdk":"test"}}')
        sdk_models = self.scratch / "sdk/pe.revit.sdk/test/models"
        sdk_models.mkdir(parents=True)
        (sdk_models / "DocFenceContract.tla").touch()
        env = {**self.env, "NUGET_PACKAGES": str(self.scratch / "sdk"), "PE_TLC_TMPDIR": "spill"}
        subprocess.run(["git", "-c", "core.hooksPath=/dev/null", "-c", "user.name=Fixture",
                        "-c", "user.email=fixture@example.test", "commit", "-q", "--allow-empty",
                        "-m", "fixture"], cwd=self.scratch, env=env, check=True)
        fake_java = self.scratch / "java-fixture"
        fake_java.write_text("""\
#!/usr/bin/env python3
import os, sys
from pathlib import Path
args = sys.argv[1:]
if "-d" in args:
    directory = Path(args[args.index("-d") + 1])
    assert directory.is_absolute() and directory.is_dir()
else:
    assert Path.cwd().name == "models"
    classes = Path(args[args.index("-cp") + 1].split(os.pathsep)[0])
    fingerprints = Path(args[args.index("-metadir") + 1])
    for path in (classes, fingerprints):
        assert path.is_absolute() and path.is_dir() and path.parent.name == "spill"
    assert args[args.index("-workers") + 1] == os.environ["PE_LOCAL_MAX_WORKERS"]
    print("Model checking completed. No error has been found.")
    print("25 distinct states found")
""")
        fake_java.chmod(0o700)
        toolchain = dict(javaBin=str(fake_java), javacBin=str(fake_java), tlcJar="unused.jar")
        (suite / "toolchain.ts").write_text(f"export const locateToolchain = () => ({json.dumps(toolchain)});")
        result = self.run_command(self.command(NODE, suite / "run-tlc.ts", "check", "Tiny"),
                                  env=env, cwd=self.scratch)
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
        self.assertIn("PASS", result.stdout)
        self.assertEqual(list((self.scratch / "spill").iterdir()), [])

    @unittest.skipUnless(NODE, "needs Node")
    def test_codegen_stages_share_one_grant(self):
        scripts = self.scratch / "scripts"
        scripts.mkdir()
        shutil.copyfile(ROOT / "ts/scripts/codegen.ts", scripts / "codegen.ts")
        (scripts / "refresh-command-table.ts").write_text("console.log(process.env.PE_HEAVY_GRANT);")
        pnpm = self.scratch / "pnpm"
        pnpm.write_text('#!/bin/sh\nprintf "%s\\n" "$PE_HEAVY_GRANT"\n')
        pnpm.chmod(0o700)
        env = {**self.env, "PATH": f"{self.scratch}{os.pathsep}{self.env['PATH']}"}
        result = self.run_command([NODE, LAUNCH, "codegen", "--", NODE, scripts / "codegen.ts"],
                                  env=env, cwd=self.scratch)
        self.assertEqual(result.returncode, 0, result.stderr)
        first, second = result.stdout.splitlines()
        self.assertRegex(first, r"^0:[0-9]+:[0-9a-f]{32}$")
        self.assertEqual(first, second)

    @unittest.skipUnless(NODE and VP.exists(), "needs the pinned vp from this checkout")
    def test_workspace_root_entry_runs_each_package_once_and_serially(self):
        fixture = self.scratch / "workspace"
        fixture.mkdir()
        root_script = json.loads((ROOT / "ts/package.json").read_text())["scripts"]["test"]
        self.assertIn('--filter "!pe-tools"', root_script)
        root_script = root_script.replace("scripts/launch.ts", json.dumps(str(LAUNCH)))
        root_script = root_script.replace("!pe-tools", "!fixture-root")
        (fixture / "count.mjs").write_text(r"""
import { appendFileSync, closeSync, openSync, unlinkSync } from "node:fs";
const name = process.argv[2];
const log = new URL("counts.txt", import.meta.url);
const lock = new URL("package-running", import.meta.url);
appendFileSync(log, name + (process.env.PE_HEAVY_GRANT ? " leased" : " bare") + "\n");
if (name !== "root") {
  closeSync(openSync(lock, "wx"));
  await new Promise(resolve => setTimeout(resolve, 100));
  unlinkSync(lock);
}
""")
        (fixture / "package.json").write_text(json.dumps({
            "name": "fixture-root", "private": True,
            "scripts": {"test": f"node count.mjs root && {root_script}"},
        }))
        (fixture / "pnpm-workspace.yaml").write_text("packages:\n  - packages/*\n")
        for name in ("a", "b"):
            package = fixture / "packages" / name
            package.mkdir(parents=True)
            (package / "package.json").write_text(json.dumps({
                "name": name, "private": True, "scripts": {"test": f"node ../../count.mjs {name}"},
            }))
        subprocess.run(["git", "init", "-q", fixture], check=True)
        env = {**self.env, "PATH": f"{VP.parent}{os.pathsep}{self.env['PATH']}"}
        result = self.run_command([VP, "run", "test"], cwd=fixture, env=env)
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
        self.assertEqual(sorted((fixture / "counts.txt").read_text().splitlines()),
                         ["a leased", "b leased", "root bare"])


if __name__ == "__main__":
    unittest.main(verbosity=2)
