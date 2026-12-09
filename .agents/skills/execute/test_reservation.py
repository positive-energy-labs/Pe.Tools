"""Lightweight real child-process falsifiers (Windows job objects, POSIX suite lock); never use shared reservation state."""
import json
import copy
from contextlib import closing
import os
from pathlib import Path
import shutil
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
    pool = (1024 if mode in ('suite','browser') else 160)*2**20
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
    kind = mode if mode in ('suite','browser') else 'codegen'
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

    def test_second_suite_waits_without_blocking_ready_browser(self):
        self.child.write_text(CHILD.replace('time.sleep(.6)', '''if 'first-suite' in sys.argv[1]:
    deadline=time.monotonic()+10
    while not Path(sys.argv[1]+'.release').exists() and time.monotonic()<deadline: time.sleep(.01)
time.sleep(.6)'''))
        first, first_receipt = self.start('first-suite','suite','10')
        until(lambda: Path(str(first_receipt)+'.child').exists())
        second, second_receipt = self.start('second-suite','suite','10')
        until(lambda: len(self.rows()) == 2)
        browser, browser_receipt = self.start('browser','browser','10')
        until(lambda: Path(str(browser_receipt)+'.child').exists())
        self.assertFalse(Path(str(second_receipt)+'.child').exists())
        Path(str(first_receipt)+'.child.release').touch()
        self.assertEqual([p.wait(timeout=8) for p in (first,second,browser)], [0,0,0])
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


class WorkerCapTests(unittest.TestCase):
    def test_cap_is_half_the_cpus_bounded_by_memory_and_never_under_two(self):
        self.assertEqual(R.worker_cap(16, 62, env={}), 8)
        self.assertEqual(R.worker_cap(8, 16, env={}), 4)
        self.assertEqual(R.worker_cap(8, 8, env={}), 2)
        self.assertEqual(R.worker_cap(2, 4, env={}), 2)
        self.assertEqual(R.worker_cap(64, 512, env={}), 32)

    def test_env_override_wins_and_zero_is_uncapped(self):
        self.assertEqual(R.worker_cap(16, 62, env={"PE_LOCAL_MAX_WORKERS": "3"}), 3)
        self.assertEqual(R.worker_cap(16, 62, env={"PE_LOCAL_MAX_WORKERS": "0"}), 0)
        self.assertEqual(R.worker_cap(16, 62, env={"PE_LOCAL_MAX_WORKERS": "lots"}), 8)
        self.assertEqual(R.worker_cap(16, 62, env={"PE_LOCAL_MAX_WORKERS": "-1"}), 8)

    def test_heavy_slots_default_and_override(self):
        self.assertEqual(R.heavy_slots(16, env={}), 2)
        self.assertEqual(R.heavy_slots(8, env={}), 1)
        self.assertEqual(R.heavy_slots(4, env={}), 1)
        self.assertEqual(R.heavy_slots(32, env={}), 4)
        self.assertEqual(R.heavy_slots(16, env={"PE_HEAVY_SLOTS": "3"}), 3)
        self.assertEqual(R.heavy_slots(16, env={"PE_HEAVY_SLOTS": "1"}), 1)
        self.assertEqual(R.heavy_slots(16, env={"PE_HEAVY_SLOTS": "0"}), 2)
        self.assertEqual(R.heavy_slots(16, env={"PE_HEAVY_SLOTS": "bad"}), 2)

    def test_read_linux_cpu_psi_parses_some_line_and_handles_missing(self):
        with tempfile.TemporaryDirectory() as tmp:
            psi = Path(tmp) / "cpu"
            psi.write_text(
                "some avg10=28.50 avg60=19.25 avg300=12.00 total=12345\n"
                "full avg10=0.00 avg60=0.00 avg300=0.00 total=0\n",
                encoding="utf-8",
            )
            self.assertEqual(R.read_linux_cpu_psi(psi), (28.5, 19.25))
            psi.write_text("malformed line\n", encoding="utf-8")
            self.assertIsNone(R.read_linux_cpu_psi(psi))
            self.assertIsNone(R.read_linux_cpu_psi(Path(tmp) / "missing"))

    def test_live_sizing_linux_psi_and_active_slots(self):
        # Calm host: full ceiling solo, split across concurrent heavy slots.
        self.assertEqual(R.granted_workers(16, 62, env={}, platform="linux", psi=(3.0, 5.0), active_heavy=1, holds_slot=True), 8)
        self.assertEqual(R.granted_workers(16, 62, env={}, platform="linux", psi=(3.0, 5.0), active_heavy=2, holds_slot=True), 4)
        # Unslotted caller alongside 1 heavy suite counts itself too (concurrent = 2).
        self.assertEqual(R.granted_workers(16, 62, env={}, platform="linux", psi=(3.0, 5.0), active_heavy=1, holds_slot=False), 4)
        self.assertEqual(R.granted_workers(16, 62, env={}, platform="linux", psi=(3.0, 5.0), active_heavy=0, holds_slot=False), 8)
        # Elevated PSI shrinks granted workers monotonically; avg60 provides hysteresis.
        self.assertEqual(R.granted_workers(16, 62, env={}, platform="linux", psi=(20.0, 15.0), active_heavy=1, holds_slot=True), 6)
        self.assertEqual(R.granted_workers(16, 62, env={}, platform="linux", psi=(28.0, 20.0), active_heavy=1, holds_slot=True), 4)
        self.assertEqual(R.granted_workers(16, 62, env={}, platform="linux", psi=(28.0, 20.0), active_heavy=2, holds_slot=True), 2)
        self.assertEqual(R.granted_workers(16, 62, env={}, platform="linux", psi=(60.0, 28.0), active_heavy=1, holds_slot=True), 2)
        self.assertEqual(R.granted_workers(16, 62, env={}, platform="linux", psi=(60.0, 28.0), active_heavy=2, holds_slot=True), 1)
        self.assertEqual(R.granted_workers(16, 62, env={}, platform="linux", psi=(4.0, 30.0), active_heavy=1, holds_slot=True), 4)
        # Missing PSI on Linux falls back cleanly to loadavg.
        self.assertEqual(R.granted_workers(16, 62, env={}, platform="linux", psi=None, loadavg=(24.0, 20.0, 16.0), active_heavy=1, holds_slot=True), 2)

    def test_live_sizing_macos_loadavg_and_windows_unchanged(self):
        # macOS falls back to loadavg normalized by CPUs, plus active heavy slots.
        self.assertEqual(R.granted_workers(16, 62, env={}, platform="darwin", loadavg=(4.0, 4.0, 4.0), active_heavy=1, holds_slot=True), 8)
        self.assertEqual(R.granted_workers(16, 62, env={}, platform="darwin", loadavg=(16.0, 12.0, 8.0), active_heavy=1, holds_slot=True), 5)
        self.assertEqual(R.granted_workers(16, 62, env={}, platform="darwin", loadavg=(16.0, 12.0, 8.0), active_heavy=2, holds_slot=True), 2)
        self.assertEqual(R.granted_workers(16, 62, env={}, platform="darwin", loadavg=(24.0, 24.0, 16.0), active_heavy=1, holds_slot=True), 2)
        self.assertEqual(R.granted_workers(16, 62, env={}, platform="darwin", loadavg=(24.0, 24.0, 16.0), active_heavy=2, holds_slot=True), 1)
        # Windows keeps static worker_cap() exactly.
        self.assertEqual(R.granted_workers(16, 62, env={}, platform="win32", psi=(90.0, 90.0), active_heavy=4, holds_slot=True), 8)

    def test_explicit_worker_override_always_wins_across_platforms(self):
        for plat in ("linux", "darwin", "win32"):
            with self.subTest(platform=plat):
                self.assertEqual(R.granted_workers(16, 62, env={"PE_LOCAL_MAX_WORKERS": "3"}, platform=plat, psi=(80.0, 80.0), loadavg=(32.0, 32.0, 32.0), active_heavy=4, holds_slot=True), 3)
                self.assertEqual(R.granted_workers(16, 62, env={"PE_LOCAL_MAX_WORKERS": "0"}, platform=plat, psi=(80.0, 80.0), loadavg=(32.0, 32.0, 32.0), active_heavy=4, holds_slot=True), 0)

    def test_grant_cli_json_is_cheap_and_honors_override(self):
        with tempfile.TemporaryDirectory() as tmp:
            env = {**os.environ, "PE_LOCAL_MAX_WORKERS": "3", "PE_HEAVY_SLOTS": "4"}
            res = subprocess.run([sys.executable, str(HERE / "reservation.py"), "grant", "--json", "--home", tmp],
                                 capture_output=True, text=True, env=env, timeout=10)
            self.assertEqual(res.returncode, 0, res.stderr)
            data = json.loads(res.stdout)
            self.assertEqual(data["workers"], 3)
            self.assertEqual(data["slots_total"], 4)
            self.assertTrue(data["override"])
            self.assertGreaterEqual(data["ceiling"], 2)

    def test_receipt_log_noop_when_unset_and_atomic_fields_when_set(self):
        with tempfile.TemporaryDirectory() as tmp:
            log_file = Path(tmp) / "receipts.jsonl"
            # Unset env var writes nothing.
            R.write_check_receipt(
                kind="suite", argv=["vp", "test"], exit_code=0,
                start_utc="2026-12-09T17:00:00.000Z", end_utc="2026-12-09T17:00:01.000Z",
                wall_s=1.0, wait_s=0.0, workers_granted=4, psi_cpu_avg10_at_start=5.5,
                cwd=tmp, git_sha="abc123", env={},
            )
            self.assertFalse(log_file.exists())

            # Set without T3CODE_THREAD_ID omits that key; argv keeps first 6 items.
            R.write_check_receipt(
                kind="verify", argv=["a", "b", "c", "d", "e", "f", "g", "h"], exit_code=2,
                start_utc="2026-12-09T17:00:00.000Z", end_utc="2026-12-09T17:00:02.500Z",
                wall_s=2.5, wait_s=0.75, workers_granted=4, psi_cpu_avg10_at_start=12.34,
                cwd=tmp, git_sha="abc123", env={"PE_CHECK_RECEIPT_LOG": str(log_file), "PE_HOST_ROLE": "worker"},
            )
            # Set with T3CODE_THREAD_ID includes it.
            R.write_check_receipt(
                kind="tlc", argv=["node", "run-tlc.ts"], exit_code=0,
                start_utc="2026-12-09T17:00:03.000Z", end_utc="2026-12-09T17:00:04.000Z",
                wall_s=1.0, wait_s=0.0, workers_granted=2, psi_cpu_avg10_at_start=None,
                cwd=tmp, git_sha="def456",
                env={"PE_CHECK_RECEIPT_LOG": str(log_file), "T3CODE_THREAD_ID": "thread:test-1", "PE_HOST_ROLE": ""},
            )
            lines = log_file.read_text(encoding="utf-8").splitlines()
            self.assertEqual(len(lines), 2)
            first, second = json.loads(lines[0]), json.loads(lines[1])
            self.assertEqual(first["argv"], ["a", "b", "c", "d", "e", "f"])
            self.assertEqual(first["kind"], "verify")
            self.assertEqual(first["exit"], 2)
            self.assertEqual(first["wall_s"], 2.5)
            self.assertEqual(first["wait_s"], 0.75)
            self.assertEqual(first["workers_granted"], 4)
            self.assertEqual(first["psi_cpu_avg10_at_start"], 12.34)
            self.assertEqual(first["cwd"], tmp)
            self.assertEqual(first["git_sha"], "abc123")
            self.assertEqual(first["host_role"], "worker")
            self.assertNotIn("T3CODE_THREAD_ID", first)
            self.assertEqual(second["T3CODE_THREAD_ID"], "thread:test-1")
            self.assertIsNone(second["psi_cpu_avg10_at_start"])

    def test_concurrent_receipt_appends_stay_atomic_valid_jsonl(self):
        with tempfile.TemporaryDirectory() as tmp:
            log_file = Path(tmp) / "concurrent.jsonl"
            env = {**os.environ, "PE_CHECK_RECEIPT_LOG": str(log_file)}
            writer = (
                f"import sys; sys.path.insert(0, {str(HERE)!r}); import reservation as R; "
                "idx = int(sys.argv[1]); "
                "[R.write_check_receipt(kind='suite', argv=['cmd', str(idx), str(i)], exit_code=0, "
                "start_utc='2026-12-09T17:00:00.000Z', end_utc='2026-12-09T17:00:01.000Z', "
                "wall_s=1.0, wait_s=0.0, workers_granted=2, psi_cpu_avg10_at_start=1.0, "
                "cwd=sys.argv[2], git_sha='abc') for i in range(5)]"
            )
            procs = [subprocess.Popen([sys.executable, "-c", writer, str(n), tmp], env=env) for n in range(4)]
            for p in procs:
                self.assertEqual(p.wait(timeout=10), 0)
            lines = log_file.read_text(encoding="utf-8").splitlines()
            self.assertEqual(len(lines), 20)
            parsed = [json.loads(line) for line in lines]
            self.assertEqual(len({(r["argv"][1], r["argv"][2]) for r in parsed}), 20)


@unittest.skipIf(os.name == "nt", "POSIX runner")
class PosixRunTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory(prefix="pe-reservation-posix-")
        self.home = Path(self.temp.name)

    def tearDown(self):
        self.temp.cleanup()

    def clean_env(self, **extra):
        env = dict(os.environ)
        for key in ("PE_LOCAL_MAX_WORKERS", "PE_HEAVY_SLOTS", "PE_HEAVY_GRANT", "PE_CHECK_RECEIPT_LOG",
                    "PE_HOST_ROLE", "T3CODE_THREAD_ID", "PE_RESERVATION_HOME", "CI"):
            env.pop(key, None)
        env.update(extra)
        return env

    def machine(self, *args, timeout=20, env=None):
        return subprocess.run(
            [sys.executable, str(HERE / 'machine.py'), 'run', *args],
            capture_output=True, text=True, timeout=timeout, env=self.clean_env() if env is None else env,
        )

    def reservation(self, *args, timeout=20, env=None):
        return subprocess.run(
            [sys.executable, str(HERE / 'reservation.py'), *args],
            capture_output=True, text=True, timeout=timeout, env=self.clean_env() if env is None else env,
        )

    def test_light_passthrough_exports_the_cap_and_keeps_argv_literal(self):
        arguments = ['literal>x', 'a|b', '"quoted"', '$HOME']
        result = self.machine('light', '--home', str(self.home), '--', sys.executable, '-c',
                              'import json,os,sys; print(json.dumps([os.environ["PE_LOCAL_MAX_WORKERS"], sys.argv[1:]]))', *arguments)
        self.assertEqual(result.returncode, 0, result.stderr)
        cap, argv = json.loads(result.stdout)
        self.assertGreaterEqual(int(cap), 1)
        self.assertLessEqual(int(cap), R.worker_cap(env={}))
        self.assertEqual(argv, arguments)
        self.assertEqual(self.machine('light', '--home', str(self.home), '--', sys.executable, '-c', 'raise SystemExit(7)').returncode, 7)

    def test_concurrent_suites_serialize_when_heavy_slots_is_one(self):
        child = 'import json,sys,time; from pathlib import Path; s=time.monotonic(); time.sleep(.8); Path(sys.argv[1]).write_text(json.dumps([s,time.monotonic()]))'
        env = self.clean_env(PE_HEAVY_SLOTS="1")
        runs = [subprocess.Popen([sys.executable, str(HERE / 'machine.py'), 'run', 'suite', '--home', str(self.home), '--wait', '10',
                                  '--', sys.executable, '-c', child, str(self.home / f'{n}.json')],
                                 stderr=subprocess.PIPE, text=True, env=env)
                for n in range(2)]
        stderrs = []
        for p in runs:
            _, err = p.communicate(timeout=20)
            self.assertEqual(p.returncode, 0, err)
            stderrs.append(err)
        (a0, a1), (b0, b1) = sorted(json.loads((self.home / f'{n}.json').read_text()) for n in range(2))
        self.assertLessEqual(a1, b0)
        self.assertTrue(any("waiting for heavy slot (1/1 held by " in err for err in stderrs), stderrs)

    def test_heavy_slots_allow_two_concurrent_and_queue_third_visibly(self):
        child = (
            'import json,os,sys,time; from pathlib import Path; '
            's=time.monotonic(); time.sleep(.9); '
            'Path(sys.argv[1]).write_text(json.dumps([s, time.monotonic(), int(os.environ["PE_LOCAL_MAX_WORKERS"])]))'
        )
        env = self.clean_env(PE_HEAVY_SLOTS="2")
        commands = [
            [sys.executable, str(HERE / 'machine.py'), 'run', 'suite', '--home', str(self.home), '--wait', '15',
             '--', sys.executable, '-c', child, str(self.home / '0.json')],
            [sys.executable, str(HERE / 'reservation.py'), 'slot', 'codegen', '--home', str(self.home), '--wait', '15',
             '--', sys.executable, '-c', child, str(self.home / '1.json')],
            [sys.executable, str(HERE / 'reservation.py'), 'slot', 'tlc', '--home', str(self.home), '--wait', '15',
             '--', sys.executable, '-c', child, str(self.home / '2.json')],
        ]
        runs = [subprocess.Popen(cmd, stderr=subprocess.PIPE, text=True, env=env) for cmd in commands]
        stderrs = []
        for p in runs:
            _, err = p.communicate(timeout=25)
            self.assertEqual(p.returncode, 0, err)
            stderrs.append(err)
        windows = sorted(json.loads((self.home / f'{n}.json').read_text()) for n in range(3))
        # First two overlap; third starts only after the earliest finishes.
        self.assertLess(windows[1][0], windows[0][1])
        self.assertGreaterEqual(windows[2][0], min(windows[0][1], windows[1][1]) - 0.05)
        self.assertTrue(any("waiting for heavy slot (2/2 held by " in err for err in stderrs), stderrs)

    def test_held_slots_time_out_with_hold_without_launching(self):
        marker = self.home / 'launched'
        env = self.clean_env(PE_HEAVY_SLOTS="2")
        with R.suite_lock(self.home / 'suite.lock', time.monotonic() + 1), \
                R.suite_lock(self.home / 'suite-1.lock', time.monotonic() + 1):
            result = self.machine('suite', '--home', str(self.home), '--wait', '0.5', '--', sys.executable, '-c',
                                  'import sys; from pathlib import Path; Path(sys.argv[1]).touch()', str(marker), env=env)
        self.assertEqual(result.returncode, 3, result.stderr)
        self.assertIn('waiting for heavy slot (2/2 held by ', result.stderr)
        self.assertIn('HOLD:', result.stderr)
        self.assertFalse(marker.exists())
        self.assertEqual(self.machine('suite', '--home', str(self.home), '--wait', '1', '--', sys.executable, '-c', 'pass', env=env).returncode, 0)

    def test_nested_slot_and_hold_inherit_parent_grant_without_deadlock(self):
        receipts = self.home / 'receipts.jsonl'
        env = self.clean_env(
            PE_HEAVY_SLOTS="1",
            PE_LOCAL_MAX_WORKERS="3",
            PE_CHECK_RECEIPT_LOG=str(receipts),
            PE_HOST_ROLE="worker",
            T3CODE_THREAD_ID="thread:nested-test",
        )
        nested = (
            'import json,os,subprocess,sys; '
            'res_py, home = sys.argv[1], sys.argv[2]; '
            'r1 = subprocess.run([sys.executable, res_py, "slot", "suite", "--home", home, "--wait", "1", "--", '
            'sys.executable, "-c", "import os; print(os.environ[\'PE_LOCAL_MAX_WORKERS\'])"], capture_output=True, text=True, check=True); '
            'p = subprocess.Popen([sys.executable, res_py, "hold", "guards", "--home", home, "--wait", "1"], '
            'stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True); '
            'line = p.stdout.readline(); p.stdin.write("0\\n"); p.stdin.close(); p.wait(timeout=5); '
            'print(json.dumps({"inner_workers": int(r1.stdout.strip()), "hold": json.loads(line), "hold_rc": p.returncode}))'
        )
        res = self.reservation('slot', 'verify', '--home', str(self.home), '--wait', '5',
                               '--', sys.executable, '-c', nested, str(HERE / 'reservation.py'), str(self.home), 'extra1', 'extra2', env=env)
        self.assertEqual(res.returncode, 0, res.stderr)
        out = json.loads(res.stdout)
        self.assertEqual(out["inner_workers"], 3)
        self.assertTrue(out["hold"]["inherited"])
        self.assertEqual(out["hold_rc"], 0)
        # Only the top-level admitted heavy run writes a receipt.
        rows = [json.loads(line) for line in receipts.read_text(encoding="utf-8").splitlines()]
        self.assertEqual(len(rows), 1)
        row = rows[0]
        self.assertEqual(row["kind"], "verify")
        self.assertEqual(row["exit"], 0)
        self.assertEqual(row["workers_granted"], 3)
        self.assertEqual(row["host_role"], "worker")
        self.assertEqual(row["T3CODE_THREAD_ID"], "thread:nested-test")
        self.assertEqual(len(row["argv"]), 6)
        self.assertTrue(row["start_utc"].endswith("Z") and row["end_utc"].endswith("Z"))
        self.assertGreaterEqual(row["wall_s"], 0.0)
        self.assertGreaterEqual(row["wait_s"], 0.0)
        self.assertTrue(row["git_sha"])
        if sys.platform.startswith("linux") and Path("/proc/pressure/cpu").is_file():
            self.assertIsInstance(row["psi_cpu_avg10_at_start"], float)

    def test_slot_allows_delegated_thread_while_machine_suite_still_refuses(self):
        env = self.clean_env(T3CODE_THREAD_ID="thread:delegated-task:abc", PE_HEAVY_SLOTS="1")
        refused = self.machine('suite', '--home', str(self.home), '--wait', '1', '--', sys.executable, '-c', 'pass', env=env)
        self.assertEqual(refused.returncode, 4)
        self.assertIn('REFUSE suite', refused.stderr)
        admitted = self.reservation('slot', 'suite', '--home', str(self.home), '--wait', '2', '--', sys.executable, '-c', 'pass', env=env)
        self.assertEqual(admitted.returncode, 0, admitted.stderr)

    def test_hold_acquires_slot_releases_on_eof_and_writes_receipt(self):
        receipts = self.home / 'hold-receipts.jsonl'
        env = self.clean_env(PE_HEAVY_SLOTS="1", PE_CHECK_RECEIPT_LOG=str(receipts))
        holder = subprocess.Popen(
            [sys.executable, str(HERE / 'reservation.py'), 'hold', 'guards', '--home', str(self.home),
             '--wait', '2', '--argv-json', json.dumps(["vp", "test", "run"])],
            stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True, env=env,
        )
        try:
            grant_line = holder.stdout.readline()
            granted = json.loads(grant_line)
            self.assertFalse(granted["inherited"])
            self.assertEqual(granted["slot"], 0)
            # While held, a second caller times out with HOLD.
            blocked = self.reservation('slot', 'suite', '--home', str(self.home), '--wait', '0',
                                       '--', sys.executable, '-c', 'pass', env=env)
            self.assertEqual(blocked.returncode, 3, blocked.stderr)
            self.assertIn('HOLD:', blocked.stderr)
            holder.stdin.write("0\n")
            holder.stdin.close()
            self.assertEqual(holder.wait(timeout=5), 0)
        finally:
            if holder.poll() is None:
                holder.kill()
                holder.wait(timeout=5)
            holder.stdout.close()
            holder.stderr.close()
        # Slot is free again and one receipt was recorded.
        after = self.reservation('slot', 'suite', '--home', str(self.home), '--wait', '1',
                                 '--', sys.executable, '-c', 'pass', env=self.clean_env(PE_HEAVY_SLOTS="1"))
        self.assertEqual(after.returncode, 0, after.stderr)
        rows = [json.loads(line) for line in receipts.read_text(encoding="utf-8").splitlines()]
        self.assertEqual(len(rows), 1)
        self.assertEqual(rows[0]["kind"], "guards")
        self.assertEqual(rows[0]["argv"], ["vp", "test", "run"])
        self.assertEqual(rows[0]["exit"], 0)

    def test_node_ts_bridge_local_workers_slot_and_hold(self):
        node = shutil.which("node")
        if not node:
            self.skipTest("node not on PATH")
        repo_root = HERE.parents[2]
        local_workers = repo_root / "ts" / "tests" / "local-workers.ts"
        receipts = self.home / "ts-receipts.jsonl"
        env = self.clean_env(
            PE_HEAVY_SLOTS="1",
            PE_RESERVATION_HOME=str(self.home),
            PE_CHECK_RECEIPT_LOG=str(receipts),
        )
        script = (
            f'import {{ localMaxWorkers, acquireHeavySlotHold }} from {json.dumps(local_workers.as_uri())}; '
            'const override = localMaxWorkers({ PE_LOCAL_MAX_WORKERS: "2" }); '
            'const uncapped = localMaxWorkers({ PE_LOCAL_MAX_WORKERS: "0" }); '
            'const ci = localMaxWorkers({ CI: "1", PE_LOCAL_MAX_WORKERS: "2" }); '
            'const live = localMaxWorkers({}); '
            'const release = await acquireHeavySlotHold("suite"); '
            'const nestedRelease = await acquireHeavySlotHold("guards"); '
            'await nestedRelease(); '
            'const grantedEnv = Boolean(process.env.PE_HEAVY_GRANT); '
            'await release(); '
            'console.log(JSON.stringify({ override, uncapped, ci, live, grantedEnv }));'
        )
        res = subprocess.run([node, "--input-type=module", "-e", script],
                             capture_output=True, text=True, env=env, timeout=15)
        self.assertEqual(res.returncode, 0, res.stderr)
        out = json.loads(res.stdout)
        self.assertEqual(out["override"], {"maxWorkers": 2})
        self.assertEqual(out["uncapped"], {})
        self.assertEqual(out["ci"], {})
        self.assertIsInstance(out["live"]["maxWorkers"], int)
        self.assertGreaterEqual(out["live"]["maxWorkers"], 1)
        self.assertTrue(out["grantedEnv"])
        rows = [json.loads(line) for line in receipts.read_text(encoding="utf-8").splitlines()]
        self.assertEqual(len(rows), 1)
        self.assertEqual(rows[0]["kind"], "suite")
        self.assertEqual(rows[0]["exit"], 0)

    def test_with_slot_script_acquires_slot_and_nested_inherits(self):
        node = shutil.which("node")
        if not node:
            self.skipTest("node not on PATH")
        repo_root = HERE.parents[2]
        with_slot = repo_root / "ts" / "scripts" / "with-slot.ts"
        receipts = self.home / "with-slot-receipts.jsonl"
        env = self.clean_env(
            PE_HEAVY_SLOTS="1",
            PE_LOCAL_MAX_WORKERS="2",
            PE_RESERVATION_HOME=str(self.home),
            PE_CHECK_RECEIPT_LOG=str(receipts),
        )
        # Nested with-slot under PE_HEAVY_SLOTS=1 must inherit without deadlocking and emit 1 receipt.
        res = subprocess.run(
            [node, str(with_slot), "verify", "--", node, str(with_slot), "suite", "--",
             node, "-e", 'console.log(JSON.stringify({ w: process.env.PE_LOCAL_MAX_WORKERS, g: Boolean(process.env.PE_HEAVY_GRANT) }))'],
            capture_output=True, text=True, env=env, timeout=15,
        )
        self.assertEqual(res.returncode, 0, res.stderr)
        out = json.loads(res.stdout)
        self.assertEqual(out, {"w": "2", "g": True})
        rows = [json.loads(line) for line in receipts.read_text(encoding="utf-8").splitlines()]
        self.assertEqual(len(rows), 1)
        self.assertEqual(rows[0]["kind"], "verify")
        self.assertEqual(rows[0]["workers_granted"], 2)

    def test_tlc_workers_and_unbypassable_entrypoints_block_when_slot_held(self):
        node = shutil.which("node")
        if not node:
            self.skipTest("node not on PATH")
        repo_root = HERE.parents[2]
        local_workers = repo_root / "ts" / "tests" / "local-workers.ts"
        env = self.clean_env(PE_HEAVY_SLOTS="1", PE_RESERVATION_HOME=str(self.home), PE_HEAVY_WAIT="0")
        # Pure tlcWorkers precedence: PE_TLA_WORKERS > PE_LOCAL_MAX_WORKERS > live grant (0/CI uncapped).
        script = (
            f'import {{ tlcWorkers }} from {json.dumps(local_workers.as_uri())}; '
            'let bad = false; try { tlcWorkers({ PE_TLA_WORKERS: "0" }); } catch { bad = true; } '
            'console.log(JSON.stringify({'
            '  fromCap: tlcWorkers({ PE_LOCAL_MAX_WORKERS: "3" }),'
            '  fromTla: tlcWorkers({ PE_TLA_WORKERS: "5", PE_LOCAL_MAX_WORKERS: "2" }),'
            '  uncapped: tlcWorkers({ PE_LOCAL_MAX_WORKERS: "0" }),'
            '  live: tlcWorkers({}),'
            '  bad,'
            '}));'
        )
        res = subprocess.run([node, "--input-type=module", "-e", script],
                             capture_output=True, text=True, env=env, timeout=15)
        self.assertEqual(res.returncode, 0, res.stderr)
        out = json.loads(res.stdout)
        self.assertEqual(out["fromCap"], 3)
        self.assertEqual(out["fromTla"], 5)
        self.assertGreaterEqual(out["uncapped"], 1)
        self.assertLessEqual(out["uncapped"], 24)
        self.assertGreaterEqual(out["live"], 1)
        self.assertLessEqual(out["live"], 24)
        self.assertTrue(out["bad"])

        # Holding the lone slot blocks with-slot.ts, run-tlc.ts (and verify.ts/gate.ts when deps installed) with exit 3 HOLD.
        targets = [
            ("with-slot", [node, str(repo_root / "ts/scripts/with-slot.ts"), "suite", "--", node, "-e", "process.exit(99)"]),
            ("run-tlc", [node, str(repo_root / "ts/tools/kernel-tla/run-tlc.ts"), "check", "ShellReadings"]),
        ]
        if (repo_root / "ts/node_modules").is_dir():
            targets.extend([
                ("verify", [node, str(repo_root / "ts/scripts/verify.ts")]),
                ("gate", [node, str(repo_root / "ts/scripts/gate.ts")]),
            ])
        with R.suite_lock(self.home / "suite.lock", time.monotonic() + 1):
            for label, cmd in targets:
                with self.subTest(entry=label):
                    blocked = subprocess.run(cmd, capture_output=True, text=True, env=env, timeout=15)
                    self.assertEqual(blocked.returncode, 3, blocked.stdout + blocked.stderr)
                    self.assertIn("HOLD:", blocked.stderr)

    def test_memory_floor_counts_the_kind_budget(self):
        with patch.object(R, 'capacity', return_value=(R.HEADROOM + 3 * R.GIB,) * 2), patch('builtins.print'):
            options = type('O', (), {'kind': 'codegen', 'wait': 0, 'home': self.home})()
            self.assertEqual(R.run_posix(options, [sys.executable, '-c', 'raise SystemExit(9)']), 3)


if __name__ == '__main__':
    unittest.main()
