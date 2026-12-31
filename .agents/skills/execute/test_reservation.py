"""Lightweight real child-process falsifiers for Linux lanes; never use shared reservation state."""
import json
import os
from pathlib import Path
import signal
import subprocess
import sys
import tempfile
import time
import unittest
from unittest.mock import patch

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))
import reservation as R


INTERVAL = ('import json,sys,time; from pathlib import Path; s=time.time(); time.sleep(1); '
            'Path(sys.argv[1]).write_text(json.dumps([s,time.time()]))')
CPUS = 'import os; print(len(os.sched_getaffinity(0)))'
LANE_TS = HERE.parents[2] / 'ts/scripts/lane.ts'


@unittest.skipIf(os.name == "nt", "Linux lanes")
class LaneTests(unittest.TestCase):
    def needs_memory_for(self, jobs):
        """A lane also waits for free memory, so on a full machine these tests would wait with it, some of them for ever."""
        room, free = R.HEADROOM + (jobs * R.BUDGETS['build'] + 1) * R.GIB, R.capacity()
        if free < room:
            self.skipTest(f'{free / R.GIB:.1f} GiB is free; {jobs} job(s) at once need {room / R.GIB:.0f}')

    def setUp(self):
        self.needs_memory_for(1)
        self.temp = tempfile.TemporaryDirectory(prefix="pe-lane-test-", ignore_cleanup_errors=True)
        self.home = Path(self.temp.name).resolve()
        clean = {k: v for k, v in os.environ.items() if not k.startswith('PE_MACHINE_')
                 and k not in ('GITHUB_ACTIONS', 'PE_HOST_ROLE', 'PE_STAGE_CPUS', 'T3CODE_THREAD_ID', 'PE_LOCAL_MAX_WORKERS')}
        self.env = {**clean, 'PE_MACHINE_RESERVATION_HOME': str(self.home)}
        self.children = []

    def tearDown(self):
        for p in self.children:
            if p.poll() is None:
                p.kill()
            p.communicate(timeout=10)
        self.temp.cleanup()

    def start(self, *args, env=None):
        p = subprocess.Popen(args, env={**self.env, **(env or {})}, stdin=subprocess.DEVNULL,
                             stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True)
        self.children.append(p)
        return p

    def run_kind(self, kind, *command, env=None, options=()):
        return self.start(sys.executable, str(HERE / 'machine.py'), 'run', kind, *options, '--', *command, env=env)

    def done(self, p, code=0):
        out, err = p.communicate(timeout=40)
        self.assertEqual(p.returncode, code, err)
        return out, err

    def intervals(self, *kinds):
        runs = [self.run_kind(kind, sys.executable, '-c', INTERVAL, str(self.home / f'{n}.span')) for n, kind in enumerate(kinds)]
        errors = [self.done(p)[1] for p in runs]
        return sorted(json.loads((self.home / f'{n}.span').read_text()) for n in range(len(kinds))), errors

    def node_holder(self, lane='build'):
        script = (f'const {{ takeLane }} = await import({json.dumps(LANE_TS.as_uri())}); await takeLane({json.dumps(lane)});'
                  'console.log("in"); setTimeout(() => {}, 60_000)')
        p = self.start('node', '--input-type=module', '-e', script)
        self.assertEqual(p.stdout.readline().strip(), 'in')
        return p

    def test_one_lane_runs_one_job_at_a_time_and_says_who_holds_it(self):
        for kinds in (('suite', 'browser'), ('build', 'codegen')):
            with self.subTest(kinds=kinds):
                spans, errors = self.intervals(*kinds)
                self.assertLessEqual(spans[0][1], spans[1][0])
                waited = ''.join(errors)
                self.assertIn(f"{R.LANES[kinds[0]]} lane", waited)

    def test_the_two_lanes_run_together(self):
        self.needs_memory_for(2)
        spans, _ = self.intervals('suite', 'build')
        self.assertLess(spans[1][0], spans[0][1])

    def test_a_nested_command_reuses_the_lane_it_is_in(self):
        machine = [sys.executable, str(HERE / 'machine.py'), 'run']
        for inner in ('suite', 'build'):
            with self.subTest(inner=inner):
                out, err = self.done(self.run_kind('suite', *machine, inner, '--', sys.executable, '-c', 'print("nested")'))
                self.assertIn('nested', out)
                self.assertNotIn('Waiting', err)

    def test_a_killed_holder_frees_the_lane_and_its_waiter_starts(self):
        holder = self.node_holder()
        waiter = self.run_kind('build', sys.executable, '-c', 'print("started")')
        first = waiter.stderr.readline() + waiter.stderr.readline() + waiter.stderr.readline()
        self.assertIn('Waiting', first)
        self.assertIn(f'pid {holder.pid}', first)
        self.assertIn(str(HERE.parents[2]), first)
        holder.kill()
        self.assertIn('started', self.done(waiter)[0])

    def test_a_killed_waiter_leaves_the_queue(self):
        holder = self.node_holder()
        self.run_kind('build', sys.executable, '-c', 'pass').kill()
        holder.kill()
        self.done(self.run_kind('build', sys.executable, '-c', 'pass'))

    def test_sigterm_stops_command_and_grandchild_and_frees_lane(self):
        pids_file = self.home / 'pids.json'
        spawn_grandchild = (
            'import json, os, subprocess, sys, time; from pathlib import Path; '
            'g = subprocess.Popen([sys.executable, "-c", "import time; time.sleep(60)"]); '
            'Path(sys.argv[1]).write_text(json.dumps([os.getpid(), g.pid])); '
            'time.sleep(60)'
        )
        p = self.run_kind('build', sys.executable, '-c', spawn_grandchild, str(pids_file))
        deadline = time.monotonic() + 8
        while not pids_file.exists() and time.monotonic() < deadline:
            time.sleep(0.02)
        self.assertTrue(pids_file.exists())
        child_pid, grand_pid = json.loads(pids_file.read_text())
        try:
            self.assertTrue(R.alive(child_pid))
            self.assertTrue(R.alive(grand_pid))
            p.send_signal(signal.SIGTERM)
            self.assertEqual(p.wait(timeout=5), 143)
            deadline = time.monotonic() + 5
            while (R.alive(child_pid) or R.alive(grand_pid)) and time.monotonic() < deadline:
                time.sleep(0.02)
            self.assertFalse(R.alive(child_pid))
            self.assertFalse(R.alive(grand_pid))
            _, err = self.done(self.run_kind('build', sys.executable, '-c', 'pass', options=('--wait', '5')))
            self.assertNotIn('Waiting', err)
        finally:
            for pid in (grand_pid, child_pid):
                if R.alive(pid):
                    os.kill(pid, 9)

    def test_zombie_process_counts_as_dead(self):
        proc = self.start(sys.executable, '-c', 'pass')
        deadline = time.monotonic() + 5
        state = ''
        while time.monotonic() < deadline:
            try:
                state = Path(f'/proc/{proc.pid}/stat').read_text().rpartition(')')[2].split()[0]
            except (OSError, IndexError):
                state = ''
            if state == 'Z':
                break
            time.sleep(0.01)
        self.assertEqual(state, 'Z')
        self.assertFalse(R.alive(proc.pid))

    def test_sigterm_collects_child_before_exiting(self):
        pid_file = self.home / 'slow-term.pid'
        slow_child = (
            'import os, signal, sys, time; from pathlib import Path; '
            'signal.signal(signal.SIGTERM, lambda *_: (time.sleep(0.2), sys.exit(0))); '
            'Path(sys.argv[1]).write_text(str(os.getpid())); '
            'time.sleep(60)'
        )
        p = self.run_kind('build', sys.executable, '-c', slow_child, str(pid_file))
        deadline = time.monotonic() + 8
        while not pid_file.exists() and time.monotonic() < deadline:
            time.sleep(0.02)
        self.assertTrue(pid_file.exists())
        child_pid = int(pid_file.read_text())
        try:
            p.send_signal(signal.SIGTERM)
            self.assertEqual(p.wait(timeout=5), 143)
            self.assertFalse(R.alive(child_pid))
        finally:
            if R.alive(child_pid):
                os.kill(child_pid, 9)

    def test_missing_executable_launches_nothing_and_leaves_lane_free(self):
        missing = str(self.home / 'no-such-executable')
        _, err = self.done(self.run_kind('build', missing), 3)
        self.assertIn('no-such-executable', err)
        _, next_err = self.done(self.run_kind('build', sys.executable, '-c', 'pass', options=('--wait', '5')))
        self.assertNotIn('Waiting', next_err)

    def test_batch_files_are_refused(self):
        for ext in ('.cmd', '.bat'):
            with self.subTest(ext=ext):
                batch = self.home / f'script{ext}'
                batch.write_text('#!/bin/sh\nexit 0\n')
                batch.chmod(0o755)
                _, err = self.done(self.run_kind('light', str(batch)), 3)
                self.assertIn('batch forwarding is unsupported', err)

    def test_sdk_session_kinds_are_admit_only(self):
        for kind in R.ADMIT_ONLY:
            with self.subTest(kind=kind):
                p = self.start(sys.executable, str(HERE / 'reservation.py'), kind, '--', sys.executable, '-c', 'raise SystemExit(99)')
                _, err = self.done(p, 4)
                self.assertIn('admit-only', err)
                self.assertIn('pe-sdk session', err)

    @unittest.skipIf(not R.build_cpus(), 'fewer than four cores')
    def test_only_a_build_is_limited_and_the_limit_reaches_a_grandchild(self):
        middle = 'import subprocess,sys; sys.exit(subprocess.call([sys.executable, "-c", sys.argv[1]]))'
        whole = sum(map(len, R.core_threads()))
        for lane, count in (('suite', whole), ('build', len(R.build_cpus()))):
            with self.subTest(lane=lane):
                self.assertEqual(int(self.done(self.run_kind(lane, sys.executable, '-c', middle, CPUS))[0]), count)
                script = (f'import {{ execFileSync }} from "node:child_process"; const {{ takeLane }} = await import({json.dumps(LANE_TS.as_uri())});'
                          f'await takeLane({json.dumps(lane)});'
                          'console.log(execFileSync(process.execPath, ["-p", "os.availableParallelism()"], { encoding: "utf8" }))')
                self.assertEqual(int(self.done(self.start('node', '--input-type=module', '-e', script))[0]), count)

    @unittest.skipIf(not R.build_cpus(), 'fewer than four cores')
    def test_gate_plans_for_the_whole_machine_unless_told_otherwise(self):
        show = 'import os; print(os.environ["PE_STAGE_CPUS"])'
        self.assertEqual(int(self.done(self.run_kind('build', sys.executable, '-c', show))[0]), sum(map(len, R.core_threads())))
        self.assertEqual(self.done(self.run_kind('build', sys.executable, '-c', show, env={'PE_STAGE_CPUS': '5'}))[0].strip(), '5')

    def test_a_build_in_a_lane_does_not_hand_its_work_to_a_shared_compiler(self):
        project = self.home / 'probe.csproj'
        project.write_text('<Project Sdk="Microsoft.NET.Sdk"><PropertyGroup><TargetFramework>net10.0</TargetFramework></PropertyGroup></Project>')
        script = (f'import {{ execFileSync }} from "node:child_process"; const {{ takeLane }} = await import({json.dumps(LANE_TS.as_uri())});'
                  'await takeLane("build");'
                  f'console.log(execFileSync("dotnet", ["msbuild", {json.dumps(str(project))}, "-getProperty:UseSharedCompilation"], {{ encoding: "utf8" }}))')
        self.assertEqual(self.done(self.start('node', '--input-type=module', '-e', script))[0].strip(), 'false')

    def test_a_child_that_outlives_its_command_does_not_keep_the_lane(self):
        leave = ('import subprocess,sys; print(subprocess.Popen([sys.executable, "-c", "import time; time.sleep(60)"],'
                 'start_new_session=True, stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL).pid)')
        node = (f'import {{ execFileSync }} from "node:child_process"; const {{ takeLane }} = await import({json.dumps(LANE_TS.as_uri())});'
                f'await takeLane("build"); console.log(execFileSync({json.dumps(sys.executable)}, ["-c", {json.dumps(leave)}], {{ encoding: "utf8" }}))')
        laned = (f'import sys; sys.path.insert(0, {str(HERE.parents[2] / "tools")!r}); import workstation;'
                 'workstation.takes_build_lane = lambda _: True; sys.exit(workstation.main(sys.argv[1:]))')
        ways = {
            'machine.py run': lambda: self.run_kind('build', sys.executable, '-c', leave),
            'lane.ts': lambda: self.start('node', '--input-type=module', '-e', node),
            'workstation.py': lambda: self.start(sys.executable, '-c', laned, 'build-lane', '--', sys.executable, '-c', leave),
        }
        for way, start in ways.items():
            with self.subTest(way=way):
                child = int(self.done(start())[0].split()[-1])
                try:
                    _, err = self.done(self.run_kind('build', sys.executable, '-c', 'pass', options=('--wait', '5')))
                    self.assertNotIn('Waiting', err)
                    self.assertTrue(R.alive(child))
                finally:
                    if R.alive(child):
                        os.kill(child, 9)

    def test_a_process_that_only_reads_the_web_config_does_not_hold_the_lane(self):
        script = ('const { resolveConfig } = await import("vite-plus"); await resolveConfig({}, "build");'
                  'console.log("read"); setTimeout(() => {}, 60_000)')
        p = subprocess.Popen(['node', '--input-type=module', '-e', script], cwd=HERE.parents[2] / 'ts/apps/web', env=self.env,
                             stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True)
        self.children.append(p)
        self.assertEqual(p.stdout.readline().strip(), 'read')
        _, err = self.done(self.run_kind('build', sys.executable, '-c', 'pass', options=('--wait', '5')))
        self.assertNotIn('Waiting', err)

    def test_ci_does_not_queue(self):
        self.node_holder()
        _, err = self.done(self.run_kind('build', sys.executable, '-c', 'pass', env={'GITHUB_ACTIONS': 'true'}))
        self.assertNotIn('Waiting', err)

    def test_an_expired_wait_launches_nothing(self):
        self.node_holder()
        marker = self.home / 'launched'
        _, err = self.done(self.run_kind('build', sys.executable, '-c', 'import sys; from pathlib import Path; Path(sys.argv[1]).touch()',
                                         str(marker), options=('--wait', '0.5')), 3)
        self.assertIn('no process launched', err)
        self.assertFalse(marker.exists())

    def test_light_work_takes_no_lane_and_gets_the_small_worker_limit(self):
        self.node_holder()
        code = 'import json,os,sys; print(json.dumps([os.environ["PE_LOCAL_MAX_WORKERS"], sys.argv[1:]]))'
        arguments = ['literal>x', 'a|b', '"quoted"', '$HOME']
        self.assertEqual(json.loads(self.done(self.run_kind('light', sys.executable, '-c', code, *arguments))[0]), [R.LIGHT_WORKERS, arguments])
        self.done(self.run_kind('light', sys.executable, '-c', 'raise SystemExit(7)'), 7)

    def test_a_build_gets_a_quarter_of_the_whole_cores(self):
        for count, expected in ((3, []), (4, [3, 7]), (8, [6, 14, 7, 15])):
            self.assertEqual(R.build_cpus([[n, n + count] for n in range(count)]), expected)


@unittest.skipIf(os.name == "nt", "POSIX flock")
class PosixTests(unittest.TestCase):
    def test_an_older_checkout_and_this_one_share_the_suite_lock(self):
        import fcntl
        with tempfile.TemporaryDirectory() as temp, open(Path(temp) / 'suite.lock', 'a') as old:
            fcntl.flock(old, fcntl.LOCK_EX)
            env = {**os.environ, 'T3CODE_THREAD_ID': ''}
            for name in ('PE_MACHINE_LANE', 'GITHUB_ACTIONS', 'PE_HOST_ROLE'):
                env.pop(name, None)
            result = subprocess.run([sys.executable, str(HERE / 'machine.py'), 'run', 'suite', '--home', temp, '--wait', '0.5', '--',
                                     sys.executable, '-c', 'pass'], env=env, capture_output=True, text=True, timeout=20)
        self.assertEqual(result.returncode, 3)
        self.assertIn('older checkout', result.stderr)

    def test_low_memory_holds_the_command(self):
        with tempfile.TemporaryDirectory() as temp, patch.object(R, 'capacity', return_value=R.HEADROOM + 3 * R.GIB):
            with self.assertRaisesRegex(TimeoutError, 'free memory'):
                R.acquire('codegen', Path(temp), time.monotonic(), os.getpid(), ['x'])


if __name__ == '__main__':
    unittest.main()
