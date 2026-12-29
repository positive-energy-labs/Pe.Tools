"""Lightweight real child-process falsifiers (lanes on both platforms, Windows job objects); never use shared reservation state."""
import json
import copy
from contextlib import closing
import os
from pathlib import Path
import subprocess
import sqlite3
import sys
import tempfile
import time
import unittest
import uuid
from unittest.mock import patch

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))
import reservation as R


WORKER = r'''
import sys, json, time, uuid, sqlite3
from contextlib import closing
from pathlib import Path
sys.path.insert(0, sys.argv[1])
import reservation as R
home, receipt, mode, wait, child = sys.argv[2:]
home = Path(home)
R.BUDGETS = {kind:1/16 for kind in R.BUDGETS}
R.HEADROOM = 64 * 2**20
original_fits = R.fits
R.fits = lambda free, commit, rows, budget: original_fits(free, commit, rows, budget, R.HEADROOM)
real_capacity = R.capacity
def capacity():
    free, commit = real_capacity()
    rows = []
    if (home/'reservations.sqlite3').exists():
        with closing(sqlite3.connect(home/'reservations.sqlite3')) as db:
            saved = db.execute('SELECT body FROM reservations WHERE id=1').fetchone()
            rows = json.loads(saved[0]) if saved else []
    # Same bounded memory pool for baseline and candidate, including measured consumption.
    usage = [R.job_read(r['job']) for r in rows if r['running']]
    pool = (1024 if mode in ('suite','build') else 160)*2**20
    return min(free, pool-sum(x[1] for x in usage)), min(commit, pool-sum(x[2] for x in usage))
R.capacity = capacity
if mode == 'blocked':
    R.capacity = lambda: (0, 0)
if mode == 'cancel':
    import threading, _thread
    R.capacity = lambda: (0, 0)
    threading.Timer(.2, _thread.interrupt_main).start()
if mode == 'cancel-running':
    import threading, _thread
    def cancel_started():
        deadline = time.monotonic()+5
        while not Path(receipt+'.child').exists() and time.monotonic() < deadline: time.sleep(.01)
        _thread.interrupt_main()
    threading.Thread(target=cancel_started, daemon=True).start()
if mode == 'spawn-fail':
    def fail(*a, **kw): raise OSError('injected spawn failure')
    R.subprocess.Popen = fail
if mode == 'stale-count':
    real_read = R.job_read
    def stale_read(name):
        _, ws, private, peak = real_read(name)
        return 99, ws, private, peak
    R.job_read = stale_read
if mode == 'report-fail':
    def fail_report(name): raise OSError('injected survivor reading failure')
    R.job_survivors = fail_report
if mode == 'baseline':
    job = 'Local\\Pe.Tools.baseline.' + uuid.uuid4().hex
    handle = R.own_job(job)
    started = time.monotonic()
    assert min(R.capacity()) >= 128*2**20
    Path(receipt + '.ready').write_text(job)
    while not (home/'go').exists(): time.sleep(.01)
    admitted = time.monotonic()
    p = R.subprocess.Popen([sys.executable, child, receipt+'.child'])
    peak_ws = peak_private = 0
    while True:
        count, ws, private, peak = R.job_read(job)
        peak_ws, peak_private = max(peak_ws, ws), max(peak_private, private, peak)
        if p.poll() is not None and count <= 1: break
        time.sleep(.05)
    Path(receipt).write_text(json.dumps(dict(setup_s=0,queue_s=0,barrier_s=admitted-started,execution_s=time.monotonic()-admitted,wall_s=time.monotonic()-started,peak_ws_bytes=peak_ws,peak_private_bytes=peak_private,result=p.returncode)))
    sys.exit(p.returncode)
try:
    kind = mode if mode in ('suite','build') else 'codegen'
    sys.exit(R.run([kind,'--owns-suite','--home',str(home),'--wait',wait,'--receipt',receipt,'--',sys.executable,child,receipt+'.child']))
except KeyboardInterrupt:
    sys.exit(130)
except (OSError, ValueError, sqlite3.Error) as error:
    print(str(error),file=sys.stderr)
    sys.exit(3)
'''

CHILD = '''import json, os, sys, time
from pathlib import Path
data = bytearray(32*2**20)
record = dict(pid=os.getpid(),start=time.monotonic())
def write():
    temp = Path(sys.argv[1]+'.tmp')
    temp.write_text(json.dumps(record))
    os.replace(temp,sys.argv[1])
write()
time.sleep(.6)
record['end'] = time.monotonic()
write()
'''


def until(predicate, timeout=8):
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        value = predicate()
        if value:
            return value
        time.sleep(.02)
    raise AssertionError("bounded observation expired")


@unittest.skipUnless(os.name == "nt", "Windows job-object admission")
class ReservationTests(unittest.TestCase):
    def setUp(self):
        self.budgets = patch.object(R,'BUDGETS',{kind:1/16 for kind in R.BUDGETS})
        self.budgets.start()
        self.temp = tempfile.TemporaryDirectory(prefix="pe-reservation-test-")
        self.home = Path(self.temp.name)
        self.worker = self.home / "worker.py"
        self.worker.write_text(WORKER)
        self.child = self.home / "child.py"
        self.child.write_text(CHILD)
        self.children = []

    def tearDown(self):
        for p in self.children:
            if p.poll() is None:
                p.terminate()
            p.wait(timeout=5)
            p.stderr.close()
        self.temp.cleanup()
        self.budgets.stop()

    def start(self, name, mode="normal", wait="3", home=None):
        receipt = self.home / (name + ".json")
        p = subprocess.Popen([sys.executable, str(self.worker), str(HERE), str(home or self.home), str(receipt), mode, wait, str(self.child)],
                             stdout=subprocess.DEVNULL, stderr=subprocess.PIPE)
        self.children.append(p)
        return p, receipt

    def rows(self):
        with R.state(self.home, time.monotonic()+2) as rows:
            return rows[:]

    def test_concurrent_admission_serializes_bounded_pool(self):
        jobs = [self.start(str(n),wait='10') for n in range(3)]
        seen_running = 0
        while any(p.poll() is None for p, _ in jobs):
            seen_running = max(seen_running, sum(r['running'] for r in self.rows()))
            time.sleep(.02)
        self.assertEqual(seen_running, 1)
        self.assertEqual([p.wait() for p, _ in jobs], [0]*3,
                         [(p.stderr.read().decode(),json.loads(r.read_text())) for p,r in jobs])
        self.assertEqual(self.rows(), [])
        metrics = [json.loads(r.read_text()) for _, r in jobs]
        self.assertGreater(max(r["queue_s"] for r in metrics), .5)
        for r in metrics:
            self.assertTrue(r['running'])
            self.assertAlmostEqual(sum(r[k] for k in ('setup_s','queue_s','execution_s','cleanup_s')),r['wall_s'],places=6)

    def test_crash_kills_descendant_and_recovers_stale_owner(self):
        p, receipt = self.start("crash")
        child_file = Path(str(receipt) + '.child')
        until(child_file.exists)
        pid = json.loads(child_file.read_text())["pid"]
        self.assertIsNotNone(R.identity(pid))
        p.terminate()
        p.wait(timeout=5)
        until(lambda: R.identity(pid) is None)
        replacement, _ = self.start("replacement")
        self.assertEqual(replacement.wait(timeout=6), 0)
        self.assertEqual(self.rows(), [])

    def test_releases_and_reports_grandchild_after_launcher_exits(self):
        grandchild = self.home/'grandchild.py'
        grandchild.write_text(CHILD.replace('time.sleep(.6)', 'time.sleep(20)'))
        self.child.write_text('import subprocess,sys,time\nfrom pathlib import Path\nsubprocess.Popen([sys.executable,' + repr(str(grandchild)) + ',sys.argv[1]])\nwhile not Path(sys.argv[1]).exists(): time.sleep(.01)\nraise SystemExit(7)\n')
        p, receipt = self.start('descendant', 'suite')
        child_file = Path(str(receipt)+'.child')
        until(child_file.exists)
        pid = json.loads(child_file.read_text())['pid']
        self.assertEqual(p.wait(timeout=3), 7)
        self.assertNotIn('end', json.loads(child_file.read_text()))
        report = json.loads(receipt.read_text())
        self.assertEqual(report['survivors'], [dict(pid=pid, name='python.exe')])
        self.assertIn(str(pid).encode(), p.stderr.read())
        until(lambda: R.identity(pid) is None)  # supervisor exit still closes its kill-on-close job
        self.assertEqual(self.rows(), [])
        self.child.write_text(CHILD)
        replacement, _ = self.start('replacement-suite', 'suite')
        self.assertEqual(replacement.wait(timeout=5), 0)
        self.assertEqual(self.rows(), [])

    def test_nested_launcher_uses_verified_outer_job(self):
        grandchild = self.home/'grandchild.py'
        grandchild.write_text(CHILD)
        self.child.write_text('import sys\nsys.path.insert(0,'+repr(str(HERE))+')\nimport reservation as R\nR.BUDGETS={kind:1/16 for kind in R.BUDGETS}\nR.capacity=lambda:(128*2**20,128*2**20)\noriginal=R.fits\nR.fits=lambda a,b,rows,budget:original(a,b,rows,budget,64*2**20)\nraise SystemExit(R.run(["codegen","--wait","0","--",sys.executable,'+repr(str(grandchild))+',sys.argv[1]]))\n')
        p, receipt = self.start('nested')
        self.assertEqual(p.wait(timeout=6), 0)
        self.assertIn('end', json.loads(Path(str(receipt)+'.child').read_text()))
        self.assertEqual(self.rows(), [])

    def test_stale_count_and_survivor_read_failure_cannot_hold_completion(self):
        for mode in ('stale-count', 'report-fail'):
            with self.subTest(mode=mode):
                p, receipt = self.start(mode, mode)
                self.assertEqual(p.wait(timeout=5), 0)
                self.assertEqual(self.rows(), [])
                self.assertEqual(json.loads(receipt.read_text())['survivors'], [])
                if mode == 'report-fail':
                    self.assertIn(b'survivor reading failed', p.stderr.read())

    def test_second_suite_waits_without_blocking_a_ready_build(self):
        self.child.write_text(CHILD.replace('time.sleep(.6)', '''if 'first-suite' in sys.argv[1]:
    deadline=time.monotonic()+10
    while not Path(sys.argv[1]+'.release').exists() and time.monotonic()<deadline: time.sleep(.01)
time.sleep(.6)'''))
        first, first_receipt = self.start('first-suite','suite','10')
        until(lambda: Path(str(first_receipt)+'.child').exists())
        second, second_receipt = self.start('second-suite','suite','10')
        until(lambda: len(self.rows()) == 2)
        build, build_receipt = self.start('build','build','10')
        until(lambda: Path(str(build_receipt)+'.child').exists())
        self.assertFalse(Path(str(second_receipt)+'.child').exists())
        Path(str(first_receipt)+'.child.release').touch()
        self.assertEqual([p.wait(timeout=8) for p in (first,second,build)], [0,0,0])
        self.assertEqual(self.rows(), [])

    def test_cancellation_running_kills_only_own_job_then_recovers(self):
        self.child.write_text(CHILD.replace('time.sleep(.6)', 'time.sleep(20)'))
        p, receipt = self.start('cancel-running', 'cancel-running')
        until(lambda: Path(str(receipt)+'.child').exists())
        pid = json.loads(Path(str(receipt)+'.child').read_text())['pid']
        self.assertEqual(p.wait(timeout=5), 130)
        until(lambda: R.identity(pid) is None)
        with R.state(self.home, time.monotonic()+2) as rows:
            R.sweep(rows)
            self.assertEqual(rows, [])

    def test_queue_timeout_cancel_and_spawn_failure_leave_no_hold(self):
        for mode, expected in [('blocked',3), ('cancel',130), ('spawn-fail',3)]:
            with self.subTest(mode=mode):
                p, receipt = self.start(mode, mode, '.3')
                self.assertEqual(p.wait(timeout=5), expected)
                self.assertEqual(self.rows(), [])
                self.assertFalse(Path(str(receipt)+'.child').exists())

    def test_pid_reuse_and_unknown_owner_fail_closed(self):
        row = dict(pid=os.getpid(), created=R.identity(os.getpid())-1, job='Local\\Pe.Tools.absent.test', running=True)
        rows = [row]
        R.sweep(rows)
        self.assertEqual(rows, [])
        with patch.object(R, 'job_read', return_value=(1,0,0,0)):
            rows = [row]
            R.sweep(rows)
            self.assertEqual(rows, [row])
        with patch.object(R, 'identity', side_effect=PermissionError('unknown owner')):
            with self.assertRaises(PermissionError): R.sweep([row])
        rows = [dict(pid=os.getpid(),created=R.identity(os.getpid()),running=False,deadline=time.monotonic()-1)]
        R.sweep(rows)
        self.assertEqual(rows, [])  # a suspended waiter cannot starve ready work

    def test_crash_releases_atomic_state_lock(self):
        locker = self.home/'locker.py'
        locker.write_text('import sys,time\nfrom pathlib import Path\nsys.path.insert(0,'+repr(str(HERE))+')\nimport reservation as R\nwith R.state(Path('+repr(str(self.home))+'),time.monotonic()+2):\n Path('+repr(str(self.home/'locked'))+').touch()\n time.sleep(20)\n')
        p = subprocess.Popen([sys.executable,str(locker)],stderr=subprocess.PIPE)
        self.children.append(p)
        until(lambda: (self.home/'locked').exists())
        p.terminate()
        p.wait(timeout=5)
        with R.state(self.home,time.monotonic()+1) as rows:
            self.assertEqual(rows, [])

    def test_commit_and_physical_debt_are_separate_without_double_charge(self):
        rows = [dict(running=True, budget=100, job='fixture')]
        with patch.object(R, 'job_read', return_value=(2,60,80,80)):
            self.assertTrue(R.fits(150,130,rows,100,10))
            self.assertFalse(R.fits(149,130,rows,100,10))
            self.assertFalse(R.fits(150,129,rows,100,10))
        with patch.object(R, 'job_read', return_value=(2,120,120,120)):
            self.assertTrue(R.fits(110,110,rows,100,10))

    def test_machine_entrypoint_light_passthrough_and_validation(self):
        machine = HERE / 'machine.py'
        result = subprocess.run([sys.executable,str(machine),'run','light','--home',str(self.home),'--',sys.executable,'-c','raise SystemExit(7)'], capture_output=True)
        self.assertEqual(result.returncode, 7, result.stderr)
        self.assertFalse((self.home/'reservations.sqlite3').exists())
        result = subprocess.run([sys.executable,str(machine),'run','revit-test','--',sys.executable], capture_output=True)
        self.assertEqual(result.returncode, 4)
        batch = self.home/'command with spaces.cmd'
        batch.write_text('@exit /b 7\n')
        result = subprocess.run([sys.executable,str(machine),'run','light','--',str(batch)],capture_output=True)
        self.assertEqual(result.returncode, 3, result.stderr)
        self.assertIn(b'batch forwarding is unsupported',result.stderr)

    def test_sdk_session_kinds_are_explicitly_admit_only(self):
        machine = HERE / 'machine.py'
        for kind in ('revit-test', 'revit-drive'):
            with self.subTest(kind=kind):
                result = subprocess.run([sys.executable, str(machine), 'run', kind,
                                         '--home', str(self.home), '--', sys.executable,
                                         '-c', 'raise SystemExit(99)'], capture_output=True, text=True, timeout=5)
                self.assertEqual(result.returncode, 4, result.stderr)
                self.assertEqual(len(result.stderr.strip().splitlines()), 1)
                self.assertIn('admit-only', result.stderr)
                self.assertIn('pe-revit session', result.stderr)
                self.assertIn('kill-on-close', result.stderr)
                self.assertFalse((self.home/'reservations.sqlite3').exists())
        for arguments in (['--help'], ['run', '--help']):
            result = subprocess.run([sys.executable, str(machine), *arguments], capture_output=True, text=True, timeout=5)
            self.assertEqual(result.returncode, 0, result.stderr)
            self.assertIn('admit-only: revit-test, revit-drive', result.stdout)

    def test_inherited_job_requires_running_owner_namespace_and_capacity(self):
        script = r'''
import json, os, sys, time, uuid
from pathlib import Path
sys.path.insert(0,sys.argv[1]); import reservation as R
home, mode = Path(sys.argv[2]), sys.argv[3]
R.BUDGETS={kind:1/16 for kind in R.BUDGETS}
key=uuid.uuid4().hex; name='Local\\Pe.Tools.reservation.'+key
handle=R.create_job(None,name) if mode=='membership' else R.own_job(name)
os.environ['PE_MACHINE_RESERVATION_JOB']=name
os.environ['PE_MACHINE_RESERVATION_HOME']=str(home)
row=dict(id=key,pid=os.getpid(),created=R.identity(os.getpid()),checkout=str(home),thread='',kind='codegen',budget=64*2**20,running=True,deadline=time.monotonic()+10,job=name)
if mode=='stale': row['created']+=1
if mode=='waiting': row['running']=False
if mode!='missing':
    with R.state(home,time.monotonic()+2) as rows: rows.append(row)
if mode=='capacity': R.capacity=lambda:(0,0)
if mode=='wrong-home': home=home/'other'
try:
    R.run(['codegen','--home',str(home),'--wait','0','--',sys.executable,'-c','from pathlib import Path; import sys; Path(sys.argv[1]).touch()',str(home/'launched')])
except (ValueError,OSError) as error:
    print(str(error)); sys.exit(3)
'''
        for mode, message in [('missing','matching running owner'),('waiting','matching running owner'),
                              ('stale','matching running owner'),('capacity','capacity'),
                              ('wrong-home','namespace'),('membership','caller and owner')]:
            with self.subTest(mode=mode):
                home=self.home/mode
                home.mkdir()
                result=subprocess.run([sys.executable,'-c',script,str(HERE),str(home),mode],capture_output=True,text=True,timeout=8)
                self.assertEqual(result.returncode,3,result.stderr)
                self.assertIn(message,result.stdout)
                self.assertFalse((home/'launched').exists())
                self.assertFalse((home/'other').exists())

    def test_persisted_schema_rejects_invalid_state_before_sweep_or_launch(self):
        key=uuid.uuid4().hex
        row=dict(id=key,pid=os.getpid(),created=R.identity(os.getpid()),checkout=str(self.home),thread='',kind='codegen',budget=64*2**20,running=True,deadline=time.monotonic()+10,job='Local\\Pe.Tools.reservation.'+key)
        invalid=[]
        for field, values in dict(budget=[-1,0,1,True,float(64*2**20)],pid=[0,True,2**32],created=[0,2**64],
                                  kind=['light',[],None],running=['true',1],deadline=[-1,float('nan'),float('inf'),10**1000],
                                  id=['bad'],job=['Local\\wrong',[]],checkout=['','relative'],thread=[0]).items():
            for value in values:
                bad={**row,field:value}; invalid.append([bad])
        missing=copy.copy(row);missing.pop('job')
        invalid.extend([[missing],[row,row],{},[None]])
        with R.state(self.home,time.monotonic()+2): pass
        for rows in invalid:
            body=json.dumps(rows)
            with closing(sqlite3.connect(self.home/'reservations.sqlite3')) as db:
                db.execute('UPDATE reservations SET body=? WHERE id=1',(body,))
                db.commit()
            with self.subTest(body=body[:160]):
                with self.assertRaises(ValueError):
                    with R.state(self.home,time.monotonic()+2):
                        self.fail('invalid state reached the sweep/admission boundary')
        with closing(sqlite3.connect(self.home/'reservations.sqlite3')) as db:
            db.execute('UPDATE reservations SET body=? WHERE id=1',(json.dumps([{**row,'budget':-1}]),))
            db.commit()
        marker=self.home/'bad.json'
        result=subprocess.run([sys.executable,str(HERE/'machine.py'),'run','codegen','--here','--home',str(self.home),'--wait','0','--',sys.executable,'-c','from pathlib import Path; import sys; Path(sys.argv[1]).touch()',str(marker)],capture_output=True,text=True,timeout=6)
        self.assertEqual(result.returncode,3,result.stderr)
        self.assertIn('invalid reservation',result.stderr)
        self.assertFalse(marker.exists())

    def test_native_physical_credit_excludes_shared_mapping_pages(self):
        script=r'''
import ctypes as c, json, mmap, os, subprocess, sys, time, uuid
from pathlib import Path
sys.path.insert(0,sys.argv[1]); import reservation as R
home=Path(sys.argv[2]); name='Local\\Pe.Tools.mapping.'+uuid.uuid4().hex
job='Local\\Pe.Tools.reservation.'+uuid.uuid4().hex
handle=R.own_job(job)
mapping=mmap.mmap(-1,8*2**20,tagname=name); mapping[:]=b'x'*(8*2**20)
code="import mmap,sys; from pathlib import Path; m=mmap.mmap(-1,8*2**20,tagname=sys.argv[1]); sum(m[::4096]); Path(sys.argv[2]).touch(); sys.stdin.readline()"
children=[subprocess.Popen([sys.executable,'-c',code,name,str(home/str(n))],stdin=subprocess.PIPE) for n in range(2)]
try:
    deadline=time.monotonic()+5
    while not all((home/str(n)).exists() for n in range(2)):
        if time.monotonic()>deadline: raise RuntimeError('children not ready')
        time.sleep(.01)
    values=[]
    for pid in [os.getpid()]+[p.pid for p in children]:
        ph=R.open_process(0x410,False,pid)
        try:
            m=R.Counters();m.size=c.sizeof(m);R.checked(R.memory_info(ph,c.byref(m),m.size))
            values.append(dict(ws=m.ws,private_ws=m.private_ws,private=m.private))
        finally: R.close(ph)
    report=dict(processes=values,credit=R.job_read(job)[1],size=c.sizeof(R.Counters),unsupported_refused=False)
    def unsupported(*args): c.set_last_error(87); return False
    R.memory_info=unsupported
    try: R.job_read(job)
    except OSError as error: report['unsupported_refused']=error.winerror==87
    print(json.dumps(report),flush=True)
finally:
    for p in children: p.stdin.close();p.wait(timeout=3)
'''
        result=subprocess.run([sys.executable,'-c',script,str(HERE),str(self.home)],capture_output=True,text=True,timeout=10)
        self.assertEqual(result.returncode,0,result.stderr)
        measured=json.loads(result.stdout)
        values=measured['processes']
        self.assertGreater(sum(v['ws'] for v in values)-measured['credit'],3*8*2**20)
        self.assertLess(abs(sum(v['private_ws'] for v in values)-measured['credit']),2*2**20)
        self.assertTrue(measured['unsupported_refused'])

    def test_batch_metacharacters_are_refused_and_executable_argv_is_literal(self):
        marker=self.home/'redirected.txt'
        arguments=['literal>'+str(marker),'literal&echo injected>'+str(marker),'%COMSPEC%','"quoted"','a|b','a^b']
        machine=HERE/'machine.py'
        for extension in ('.cmd','.bat'):
            batch=self.home/('pass'+extension)
            batch.write_text('@echo RECEIVED:%*\n')
            result=subprocess.run([sys.executable,str(machine),'run','light','--',str(batch),*arguments],capture_output=True,text=True,timeout=5)
            self.assertEqual(result.returncode,3,result.stderr)
            self.assertIn('batch forwarding is unsupported',result.stderr)
            self.assertFalse(marker.exists())
        result=subprocess.run([sys.executable,str(machine),'run','light','--',sys.executable,'-c','import json,sys; print(json.dumps(sys.argv[1:]))',*arguments],capture_output=True,text=True,timeout=5)
        self.assertEqual(result.returncode,0,result.stderr)
        self.assertEqual(json.loads(result.stdout),arguments)
        self.assertFalse(marker.exists())


INTERVAL = ('import json,sys,time; from pathlib import Path; s=time.time(); time.sleep(1); '
            'Path(sys.argv[1]).write_text(json.dumps([s,time.time()]))')
CPUS = '''import ctypes as c, os
if hasattr(os, "sched_getaffinity"):
    print(len(os.sched_getaffinity(0)))
else:
    k, mine, all_ = c.WinDLL("kernel32"), c.c_size_t(), c.c_size_t()
    k.GetCurrentProcess.restype = c.c_void_p
    assert k.GetProcessAffinityMask(c.c_void_p(k.GetCurrentProcess()), c.byref(mine), c.byref(all_))
    print(mine.value.bit_count())'''
LANE_TS = HERE.parents[2] / 'ts/scripts/lane.ts'


class LaneTests(unittest.TestCase):
    def needs_memory_for(self, jobs):
        """A lane also waits for free memory, so on a full machine these tests would wait with it, some of them for ever."""
        room, free = R.HEADROOM + (jobs * R.BUDGETS['build'] + 1) * R.GIB, min(R.capacity())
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

    def leave_room_for_one_build(self):
        for _ in range(R.AT_ONCE['build'] - 1):
            self.node_holder()

    def test_one_lane_runs_one_job_at_a_time_and_says_who_holds_it(self):
        self.leave_room_for_one_build()
        for kinds in (('suite', 'browser'), ('build', 'codegen')):
            with self.subTest(kinds=kinds):
                spans, errors = self.intervals(*kinds)
                self.assertLessEqual(spans[0][1], spans[1][0])
                waited = ''.join(errors)
                self.assertIn(f"{R.LANES[kinds[0]]} lane", waited)

    @unittest.skipIf(R.AT_ONCE['build'] == 1, 'one build at a time here')
    def test_two_builds_run_together_and_a_third_waits(self):
        self.needs_memory_for(2)
        spans, errors = self.intervals('build', 'build', 'build')
        self.assertLess(spans[1][0], spans[0][1])
        self.assertLessEqual(min(end for _, end in spans[:2]), spans[2][0])
        self.assertEqual(sum('Waiting' in error for error in errors), 1)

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
        self.leave_room_for_one_build()
        holder = self.node_holder()
        waiter = self.run_kind('build', sys.executable, '-c', 'print("started")')
        first = waiter.stderr.readline() + waiter.stderr.readline() + waiter.stderr.readline()
        self.assertIn('Waiting', first)
        self.assertIn(f'pid {holder.pid}', first)
        self.assertIn(str(HERE.parents[2]), first)
        holder.kill()
        self.assertIn('started', self.done(waiter)[0])

    def test_a_killed_waiter_leaves_the_queue(self):
        self.leave_room_for_one_build()
        holder = self.node_holder()
        self.run_kind('build', sys.executable, '-c', 'pass').kill()
        holder.kill()
        self.done(self.run_kind('build', sys.executable, '-c', 'pass'))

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
        self.leave_room_for_one_build()
        # Elsewhere the child may inherit the lane's lock file. Windows has none, and there it would hold this test's own output pipe open.
        leave = ('import subprocess,sys; print(subprocess.Popen([sys.executable, "-c", "import time; time.sleep(60)"], close_fds=sys.platform == "win32",'
                 'start_new_session=True, stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL).pid)')
        node = (f'import {{ execFileSync }} from "node:child_process"; const {{ takeLane }} = await import({json.dumps(LANE_TS.as_uri())});'
                f'await takeLane("build"); console.log(execFileSync({json.dumps(sys.executable)}, ["-c", {json.dumps(leave)}], {{ encoding: "utf8" }}))')
        laned = (f'import sys; sys.path.insert(0, {str(HERE.parents[2] / "tools")!r}); import workstation;'
                 'workstation.takes_build_lane = lambda _: True; sys.exit(workstation.main(sys.argv[1:]))')
        ways = {
            'machine.py run': lambda: self.run_kind('build', sys.executable, '-c', leave),
            'lane.ts': lambda: self.start('node', '--input-type=module', '-e', node),
            'workstation.py': lambda: self.start(sys.executable, '-c', laned, 'with-sdk-source', '--', sys.executable, '-c', leave,
                                                 env={'PE_SDK_FEED': str(HERE)}),
        }
        for way, start in ways.items():
            with self.subTest(way=way):
                child = int(self.done(start())[0].split()[-1])
                try:
                    _, err = self.done(self.run_kind('build', sys.executable, '-c', 'pass', options=('--wait', '5')))
                    self.assertNotIn('Waiting', err)
                    if os.name != 'nt':  # there the job object ends what `run` leaves behind
                        self.assertTrue(R.alive(child))
                finally:
                    if R.alive(child):
                        os.kill(child, 9)

    def test_a_process_that_only_reads_the_web_config_does_not_hold_the_lane(self):
        self.leave_room_for_one_build()
        # `vp run` reads it as a build, then lives as long as the task it runs, a Host for one.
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
        self.leave_room_for_one_build()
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
            self.assertEqual(R.build_cpus([[n, n + count] for n in range(count)], 1), expected)
        self.assertEqual(R.build_cpus([[n] for n in range(8)], 2), [4, 5, 6, 7])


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
        with tempfile.TemporaryDirectory() as temp, patch.object(R, 'capacity', return_value=(R.HEADROOM + 3 * R.GIB,) * 2):
            with self.assertRaisesRegex(TimeoutError, 'free memory'):
                R.acquire('codegen', Path(temp), time.monotonic(), os.getpid(), ['x'])


if __name__ == '__main__':
    unittest.main()
