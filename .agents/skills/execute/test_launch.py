"""Heavy-command launcher: slot pool, worker grant, grant validation, teardown, and the Node entry.

Pure sizing tests run everywhere. Process tests need POSIX flock and process groups (Linux, macOS);
the Node tests need `node`, and the Vite+ recursion fixture needs this checkout's ts install.
"""
import json
import os
import shutil
import signal
import subprocess
import sys
import tempfile
import time
import unittest
from pathlib import Path

HERE = Path(__file__).resolve().parent
ROOT = HERE.parents[2]
sys.path.insert(0, str(HERE))
import reservation as R  # noqa: E402

RESERVATION = str(HERE / "reservation.py")
LAUNCH = str(ROOT / "ts" / "scripts" / "launch.ts")
NODE = shutil.which("node")
VP = ROOT / "ts" / "node_modules" / ".bin" / "vp"
POSIX = os.name != "nt"
PRINT_GRANT = "import os; print(os.environ.get('PE_HEAVY_GRANT', 'none'), os.environ.get('PE_LOCAL_MAX_WORKERS', 'none'))"


def until(condition, seconds=8.0):
    deadline = time.monotonic() + seconds
    while time.monotonic() < deadline:
        if condition():
            return True
        time.sleep(0.05)
    return condition()


def alive(pid):
    try:
        os.kill(pid, 0)
    except ProcessLookupError:
        return False
    stat = Path(f"/proc/{pid}/stat")  # Linux: a zombie awaiting its reaper is not running
    try:
        return stat.read_text().rsplit(")", 1)[1].split()[0] != "Z"
    except OSError:
        return True


class Sizing(unittest.TestCase):
    def test_slots_default_to_an_eighth_of_the_cpus(self):
        self.assertEqual(R.heavy_slots(cpus=16, env={}), 2)
        self.assertEqual(R.heavy_slots(cpus=4, env={}), 1)
        self.assertEqual(R.heavy_slots(cpus=0, env={}), 1)  # unreadable CPUs
        self.assertEqual(R.heavy_slots(cpus=16, env={"PE_HEAVY_SLOTS": "3"}), 3)
        for bad in ("0", "-1", "2.0", "x"):
            self.assertEqual(R.heavy_slots(cpus=16, env={"PE_HEAVY_SLOTS": bad}), 2, bad)

    def test_one_decimal_grammar(self):
        self.assertEqual([R.decimal(v) for v in ("3", " 3 ", "0", "3e0", "-1", "²", "", None)], [3, 3, 0, None, None, None, None, None])
        self.assertEqual(R.worker_cap(env={"PE_LOCAL_MAX_WORKERS": "²"}, cpus=16, mem_gib=64), 8)

    def test_pressure_scale(self):
        linux = lambda psi: R.pressure_scale(platform="linux", cpus=16, psi=psi, loadavg=None)
        self.assertEqual(linux((5.0, 2.0)), 1.0)
        self.assertAlmostEqual(linux((25.0, 3.0)), 0.625)
        self.assertAlmostEqual(linux((3.0, 25.0)), 0.625)  # the larger window drives it
        self.assertEqual(linux((58.0, 40.0)), 0.25)
        self.assertEqual(linux(None), 1.0)  # no PSI and no load average: neutral
        self.assertAlmostEqual(R.pressure_scale(platform="darwin", cpus=8, loadavg=(8.0, 4.0, 1.0)), 0.625)
        self.assertEqual(R.pressure_scale(platform="darwin", cpus=8, loadavg=(2.0, 2.0, 2.0)), 1.0)
        with tempfile.NamedTemporaryFile("w", delete=False) as f:
            f.write("some avg10=31.00 avg60=12.50 avg300=4.00 total=1\nfull avg10=0.00 avg60=0.00 avg300=0.00 total=0\n")
        self.addCleanup(os.unlink, f.name)
        self.assertEqual(R.read_linux_cpu_psi(Path(f.name)), (31.0, 12.5))

    def test_grants_partition_the_ceiling(self):
        cap = R.worker_cap(env={})
        self.assertEqual(R.grant_workers({}, 1, [], 1.0), cap)
        self.assertEqual(R.grant_workers({}, 2, [], 1.0), max(1, cap // 2))
        self.assertEqual(R.grant_workers({}, 2, [{"workers": cap}], 1.0), 1)  # never past the ceiling
        self.assertEqual(R.grant_workers({}, 2, [{"workers": 0}], 1.0), 1)  # an uncapped holder counts as the ceiling
        self.assertEqual(R.grant_workers({}, 1, [], 0.25), max(1, cap // 4))
        self.assertEqual(R.grant_workers({"PE_LOCAL_MAX_WORKERS": "5"}, 2, [{"workers": cap}], 0.25), 5)
        self.assertEqual(R.grant_workers({"PE_LOCAL_MAX_WORKERS": "0"}, 2, [], 1.0), 0)


class Pool(unittest.TestCase):
    """A private slot pool of one per test; no test of its own."""
    def setUp(self):
        self.home = Path(tempfile.mkdtemp(prefix="pe-heavy-"))
        self.addCleanup(shutil.rmtree, self.home, ignore_errors=True)
        self.env = {**os.environ, "PE_HEAVY_HOME": str(self.home), "PE_HEAVY_SLOTS": "1"}
        for key in ("PE_HEAVY_GRANT", "PE_HEAVY_DEPTH", "PE_LOCAL_MAX_WORKERS", "CI"):
            self.env.pop(key, None)
        self.procs = []
        self.addCleanup(self.reap)

    def reap(self):
        for proc in self.procs:
            if proc.poll() is None:
                proc.kill()
            proc.communicate()

    def start(self, *args, env=None, **kw):
        proc = subprocess.Popen(list(args), env=env or self.env, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True, **kw)
        self.procs.append(proc)
        return proc

    def launch(self, *command, label="test", wait=None, env=None, grace="1"):
        extra = ["--wait", str(wait)] if wait is not None else []
        return subprocess.run([sys.executable, RESERVATION, "launch", label, "--grace", grace, *extra, "--", *command],
                              env=env or self.env, capture_output=True, text=True, timeout=60)

    def held(self):
        return R.holder(R.slot_file(self.home.resolve(), 0))


@unittest.skipUnless(POSIX, "heavy slots are POSIX flock; Windows launches stay direct")
class Launcher(Pool):
    def test_grant_is_exported_and_a_nested_launch_inherits_without_a_second_slot(self):
        inner = f"import subprocess, sys; sys.exit(subprocess.call([sys.executable, {RESERVATION!r}, 'launch', 'gate', '--wait', '0', '--', sys.executable, '-c', {PRINT_GRANT!r}]))"
        done = self.launch(sys.executable, "-c", f"{PRINT_GRANT}; import subprocess, sys; sys.exit(subprocess.call([sys.executable, '-c', {inner!r}]))")
        self.assertEqual(done.returncode, 0, done.stderr)
        outer, nested = done.stdout.split("\n")[:2]
        self.assertRegex(outer, r"^0:[0-9a-f]{32} [0-9]+$")
        self.assertEqual(outer, nested)  # same grant and worker count, one slot, no wait
        self.assertIsNone(self.held())

    def test_second_launch_waits_then_holds_without_launching(self):
        first = self.start(sys.executable, RESERVATION, "launch", "verify", "--", "sleep", "3")
        self.assertTrue(until(lambda: self.held() is not None))
        marker = self.home / "ran"
        second = self.launch("touch", str(marker), label="gate", wait=1)
        self.assertEqual(second.returncode, 3)
        self.assertIn("waiting for verify (checkout ", second.stderr)
        self.assertFalse(marker.exists())
        first.wait(10)
        self.assertEqual(self.launch("touch", str(marker), wait=5).returncode, 0)
        self.assertTrue(marker.exists())

    def test_slot_state_is_private_and_minimal(self):
        self.start(sys.executable, RESERVATION, "launch", "codegen", "--", "sh", "-c", "sleep 2", "secret-argument")
        self.assertTrue(until(lambda: self.held() is not None and self.held().get("nonce")))
        path = R.slot_file(self.home.resolve(), 0)
        self.assertEqual(path.stat().st_mode & 0o777, 0o600)
        meta = self.held()
        self.assertEqual(set(meta), {"label", "nonce", "workers", "checkout", "pid", "since"})
        self.assertEqual(meta["label"], "codegen")
        self.assertRegex(meta["checkout"], r"^[0-9a-f]{12}$")
        self.assertNotIn("secret-argument", path.read_text())
        self.assertNotIn(str(Path.home()), path.read_text())

    def test_stale_copied_and_malformed_grants_are_refused(self):
        done = self.launch(sys.executable, "-c", PRINT_GRANT)
        grant = done.stdout.split()[0]
        check = lambda env: subprocess.run([sys.executable, RESERVATION, "grant-check"], env={**self.env, **env}, capture_output=True, text=True)
        stale = check({"PE_HEAVY_GRANT": grant, "PE_HEAVY_HOME": str(self.home.resolve())})
        self.assertEqual(stale.returncode, 3)
        self.assertIn("no longer held", stale.stderr)
        self.start(sys.executable, RESERVATION, "launch", "verify", "--", "sleep", "3")
        self.assertTrue(until(lambda: (self.held() or {}).get("nonce")))
        stolen = check({"PE_HEAVY_GRANT": grant, "PE_HEAVY_HOME": str(self.home.resolve())})
        self.assertEqual(stolen.returncode, 3)
        self.assertIn("held by another launch", stolen.stderr)
        for bad in ({"PE_HEAVY_GRANT": "0:xyz"}, {"PE_HEAVY_GRANT": grant, "PE_HEAVY_HOME": "relative"}):
            self.assertEqual(check(bad).returncode, 3)
        marker = self.home / "ran"
        refused = self.launch("touch", str(marker), env={**self.env, "PE_HEAVY_GRANT": grant})
        self.assertEqual(refused.returncode, 3)
        self.assertFalse(marker.exists())

    def test_a_symlinked_home_is_canonical_for_every_hop(self):
        link = Path(tempfile.mkdtemp(prefix="pe-heavy-link-")) / "home"
        self.addCleanup(shutil.rmtree, link.parent, ignore_errors=True)
        link.symlink_to(self.home, target_is_directory=True)
        env = {**self.env, "PE_HEAVY_HOME": str(link)}
        nested = f"import subprocess, sys; print(subprocess.call([sys.executable, {RESERVATION!r}, 'grant-check']))"
        done = self.launch(sys.executable, "-c", f"import os; print(os.environ['PE_HEAVY_HOME']); {nested}", env=env)
        self.assertEqual(done.returncode, 0, done.stderr)
        home, nested_exit = done.stdout.split()
        self.assertEqual(home, str(self.home.resolve()))
        self.assertEqual(nested_exit, "0")

    def test_recursive_relaunch_is_bounded(self):
        script = self.home / "again.sh"
        script.write_text(f'exec "{sys.executable}" "{RESERVATION}" launch test -- sh "{script}"\n')
        done = self.launch("sh", str(script))
        self.assertEqual(done.returncode, 3)
        self.assertIn("nested heavy launches", done.stderr)

    def test_parent_only_cancellation_stops_the_workload_and_frees_the_slot(self):
        pidfile = self.home / "pid"
        parent = self.start(sys.executable, "-c", "import subprocess, sys, time; subprocess.Popen(sys.argv[1:]); time.sleep(60)",
                            sys.executable, RESERVATION, "launch", "test", "--grace", "1", "--", "sh", "-c", f'echo $$ > "{pidfile}"; sleep 60')
        self.assertTrue(until(lambda: pidfile.exists() and pidfile.read_text().strip()))
        workload = int(pidfile.read_text())
        parent.kill()  # a task manager that knows only the outer PID
        parent.wait()
        self.assertTrue(until(lambda: not alive(workload)), "workload survived its launcher's parent")
        self.assertTrue(until(lambda: self.held() is None))

    def test_abrupt_supervisor_death_keeps_the_slot_until_the_workload_ends(self):
        pidfile = self.home / "pid"
        supervisor = self.start(sys.executable, RESERVATION, "launch", "verify", "--", "sh", "-c", f'echo $$ > "{pidfile}"; sleep 3')
        self.assertTrue(until(lambda: pidfile.exists() and pidfile.read_text().strip()))
        workload = int(pidfile.read_text())
        supervisor.send_signal(signal.SIGKILL)
        supervisor.wait()
        self.assertTrue(alive(workload))
        self.assertIsNotNone(self.held())  # the workload's inherited descriptor still holds it
        self.assertEqual(self.launch("true", wait=0.5).returncode, 3)
        self.assertTrue(until(lambda: self.held() is None, 10))

    def test_descendants_that_outlive_the_command_are_stopped_before_release(self):
        pidfile = self.home / "pid"
        started = time.monotonic()
        done = self.launch("sh", "-c", f'(trap "" TERM; exec sleep 30) & echo $! > "{pidfile}"; exit 7')
        self.assertEqual(done.returncode, 7)
        self.assertGreaterEqual(time.monotonic() - started, 0.9)  # waited the grace for a TERM-ignoring child
        self.assertFalse(alive(int(pidfile.read_text())))
        self.assertIsNone(self.held())

    def test_signals_cancel_the_workload(self):
        pidfile = self.home / "pid"
        supervisor = self.start(sys.executable, RESERVATION, "launch", "test", "--grace", "1", "--", "sh", "-c", f'echo $$ > "{pidfile}"; sleep 60')
        self.assertTrue(until(lambda: pidfile.exists() and pidfile.read_text().strip()))
        supervisor.send_signal(signal.SIGTERM)
        self.assertEqual(supervisor.wait(10), 128 + signal.SIGTERM)
        self.assertFalse(alive(int(pidfile.read_text())))
        self.assertIsNone(self.held())

    def test_setup_lease_serializes_in_process(self):
        script = (f"import os, sys; sys.path.insert(0, {str(HERE)!r}); import reservation as R\n"
                  "with R.heavy_lease('setup', wait=0):\n    print(os.environ['PE_HEAVY_GRANT']); sys.stdout.flush(); import time; time.sleep(2)\n")
        first = self.start(sys.executable, "-c", script)
        self.assertTrue(until(lambda: (self.held() or {}).get("label") == "setup"))
        second = subprocess.run([sys.executable, "-c", script], env=self.env, capture_output=True, text=True, timeout=30)
        self.assertNotEqual(second.returncode, 0)
        self.assertIn("TimeoutError", second.stderr)
        self.assertEqual(first.wait(10), 0)
        self.assertIsNone(self.held())


@unittest.skipUnless(POSIX and NODE, "the Node entry's leased path is POSIX; needs node")
class NodeEntry(Pool):
    def node(self, *command, env=None, **kw):
        return subprocess.run([NODE, LAUNCH, "test", "--", *command], env=env or self.env, capture_output=True, text=True, timeout=60, **kw)

    def test_leases_then_inherits(self):
        done = self.node(NODE, LAUNCH, "gate", "--", sys.executable, "-c", PRINT_GRANT)
        self.assertEqual(done.returncode, 0, done.stderr)
        self.assertRegex(done.stdout, r"^0:[0-9a-f]{32} [0-9]+\n$")

    def test_watch_ci_and_missing_python_run_direct(self):
        watch = self.node(sys.executable, "-c", PRINT_GRANT, "watch")
        self.assertEqual(watch.stdout, "none none\n")
        self.assertIn("watch sessions are never leased", watch.stderr)
        ci = self.node(sys.executable, "-c", PRINT_GRANT, env={**self.env, "CI": "1"})
        self.assertEqual((ci.stdout, ci.stderr), ("none none\n", ""))
        bare = Path(tempfile.mkdtemp(prefix="pe-node-only-"))
        self.addCleanup(shutil.rmtree, bare, ignore_errors=True)
        (bare / "node").symlink_to(NODE)
        lone = self.node("node", "-e", "console.log(process.env.PE_HEAVY_GRANT ?? 'none')", env={**self.env, "PATH": str(bare)})
        self.assertEqual(lone.returncode, 0, lone.stderr)
        self.assertEqual(lone.stdout, "none\n")
        self.assertIn("no Python 3.9+", lone.stderr)

    def test_invalid_inherited_grant_stops_before_the_command(self):
        marker = self.home / "ran"
        done = self.node("touch", str(marker), env={**self.env, "PE_HEAVY_GRANT": "0:" + "a" * 32, "PE_HEAVY_HOME": str(self.home)})
        self.assertEqual(done.returncode, 3)
        self.assertFalse(marker.exists())

    def test_self_leasing_script_runs_its_body_once_under_a_grant(self):
        script = self.home / "self.ts"
        script.write_text(f'import {{ admit }} from {json.dumps(LAUNCH)};\nawait admit("gate");\n'
                          f'console.log(process.env.PE_HEAVY_GRANT ?? "none");\n')
        done = subprocess.run([NODE, str(script)], env=self.env, capture_output=True, text=True, timeout=60)
        self.assertEqual(done.returncode, 0, done.stderr)
        self.assertRegex(done.stdout, r"^0:[0-9a-f]{32}\n$")

    def test_killing_the_node_launcher_stops_the_workload(self):
        pidfile = self.home / "pid"
        launcher = self.start(NODE, LAUNCH, "test", "--", "sh", "-c", f'echo $$ > "{pidfile}"; sleep 60')
        self.assertTrue(until(lambda: pidfile.exists() and pidfile.read_text().strip()))
        launcher.kill()
        launcher.wait()
        self.assertTrue(until(lambda: not alive(int(pidfile.read_text()))))
        self.assertTrue(until(lambda: self.held() is None, 15))

    def test_sigterm_to_the_node_launcher_is_forwarded(self):
        pidfile = self.home / "pid"
        launcher = self.start(NODE, LAUNCH, "test", "--", "sh", "-c", f'echo $$ > "{pidfile}"; sleep 60')
        self.assertTrue(until(lambda: pidfile.exists() and pidfile.read_text().strip()))
        launcher.send_signal(signal.SIGTERM)
        self.assertEqual(launcher.wait(20), 128 + signal.SIGTERM)
        self.assertFalse(alive(int(pidfile.read_text())))
        self.assertIsNone(self.held())

    @unittest.skipUnless(VP.exists(), "needs this checkout's ts install (vp)")
    def test_workspace_test_script_runs_each_package_once_under_one_lease(self):
        # Review blocker 1: `vp run -r test` selected the root and re-ran its own script. ts/package.json
        # filters the root out; this fixture uses the same shape and counts every invocation.
        fixture = Path(tempfile.mkdtemp(prefix="pe-vp-fixture-"))
        self.addCleanup(shutil.rmtree, fixture, ignore_errors=True)
        script = json.loads((ROOT / "ts" / "package.json").read_text())["scripts"]["test"]
        self.assertIn('--filter "!pe-tools"', script)
        self.assertNotIn(" -r ", script)
        tail = script.split(" -- ", 1)[1].replace("!pe-tools", "!fixture-root")
        (fixture / "count.mjs").write_text('import { appendFileSync } from "node:fs";\n'
            'appendFileSync(new URL("./counts.txt", import.meta.url), `${process.argv[2]} ${process.env.PE_HEAVY_GRANT ? "leased" : "bare"}\\n`);\n')
        (fixture / "package.json").write_text(json.dumps({"name": "fixture-root", "private": True, "type": "module",
            "scripts": {"test": f"node count.mjs root && node {json.dumps(LAUNCH)} test -- {tail}"}}))
        (fixture / "pnpm-workspace.yaml").write_text("packages:\n  - packages/*\n")
        for name, scripts in (("a", {"test": "node ../../count.mjs a"}), ("b", {"test": "node ../../count.mjs b"}), ("c", {})):
            (fixture / "packages" / name).mkdir(parents=True)
            (fixture / "packages" / name / "package.json").write_text(json.dumps({"name": name, "private": True, "scripts": scripts}))
        subprocess.run(["git", "init", "-q"], cwd=fixture, check=True)
        env = {**self.env, "PATH": f"{VP.parent}{os.pathsep}{self.env['PATH']}"}
        done = subprocess.run([str(VP), "run", "test"], cwd=fixture, env=env, capture_output=True, text=True, timeout=120)
        self.assertEqual(done.returncode, 0, done.stdout + done.stderr)
        self.assertEqual(sorted((fixture / "counts.txt").read_text().splitlines()), ["a leased", "b leased", "root bare"])
        self.assertIsNone(self.held())


if __name__ == "__main__":
    unittest.main(verbosity=2)
