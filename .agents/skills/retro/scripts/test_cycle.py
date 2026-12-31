"""Deterministic checks for the cycle report, including real temporary git repos (zero mocks)."""
import contextlib
import datetime as dt
import io
import json
import os
from pathlib import Path
import re
import sqlite3
import subprocess
import tempfile
import unittest

from cadence import parse_cycle
import cycle
from cycle import (backlog_counts, branch_rows, cycles_without_new_valid, evaluate_rows, evidence_tips,
                   format_run_so_far, invented_messages, merged_name, next_n, own_start, parse_ceiling,
                   parse_rows, parse_route_folders, pending_requests, read_tip, resolve,
                   row_counts, run_so_far_text, three_counts, wave_rows)
from pulse import ESTIMATE, code_lines, is_prod, is_test, line_verdict


@contextlib.contextmanager
def in_dir(path):
    prev = os.getcwd()
    os.chdir(path)
    try:
        yield
    finally:
        os.chdir(prev)


class TempGitRepo:
    """Minimal real git repository helper with deterministic commit timestamps."""

    def __init__(self, root: Path, with_origin: bool = False):
        self.root = root
        self.root.mkdir(parents=True, exist_ok=True)
        self.git('init', '-b', 'main')
        self.git('config', 'user.name', 'Test User')
        self.git('config', 'user.email', 'test@example.com')
        self.git('config', 'commit.gpgsign', 'false')
        self.origin = None
        if with_origin:
            self.origin = root.parent / (root.name + '-origin.git')
            subprocess.run(['git', 'init', '--bare', '-b', 'main', str(self.origin)],
                           check=True, capture_output=True, text=True)
            self.git('remote', 'add', 'origin', str(self.origin))

    def git(self, *args, env=None):
        run_env = os.environ.copy()
        if env:
            run_env.update(env)
        p = subprocess.run(['git', *args], cwd=self.root, capture_output=True, text=True, env=run_env)
        if p.returncode:
            raise RuntimeError('git %s failed: %s' % (' '.join(args), p.stderr.strip()))
        return p.stdout.strip()

    def commit(self, files, message, when_iso='2026-12-25T08:00:00+00:00'):
        for rel, content in files.items():
            target = self.root / rel
            target.parent.mkdir(parents=True, exist_ok=True)
            target.write_text(content, encoding='utf-8')
            self.git('add', rel)
        self.git('commit', '-m', message, env={
            'GIT_AUTHOR_DATE': when_iso,
            'GIT_COMMITTER_DATE': when_iso,
        })
        return self.git('rev-parse', 'HEAD')

    def run_cycle(self, run_dir, branch, map_path=None, base=None, now=None, if_older_than=None):
        argv = [str(run_dir), '--root', 'root-thread', '--branch', branch]
        if if_older_than is not None:
            argv += ['--if-older-than', str(if_older_than)]
        if map_path is not None:
            argv += ['--map', str(map_path)]
        if base is not None:
            argv += ['--base', base]
        prev_db = cycle.DB
        cycle.DB = self.root / '.missing-statev2.sqlite'
        try:
            with in_dir(self.root):
                rc = cycle.main(argv, now=now)
        finally:
            cycle.DB = prev_db
        if rc != 0:
            raise AssertionError('cycle.main returned %d' % rc)
        files = cycle.cycle_files(run_dir / 'cycle')
        return files[-1].read_text(encoding='utf-8')


class CycleTests(unittest.TestCase):
    def test_numbering_and_previous_tip(self):
        with tempfile.TemporaryDirectory() as tmp:
            directory = Path(tmp)
            self.assertEqual(next_n(directory), 1)
            for name in ('1.md', '9.md', '10.md', 'notes.md'):
                (directory / name).write_text('Tip: `' + 'a' * 40 + '` (aaaaaaaa) subject\n', encoding='utf-8')
            self.assertEqual(next_n(directory), 11)
            self.assertEqual(read_tip(directory / '10.md'), 'a' * 40)
            (directory / '11.md').write_text('Previous tip: ' + 'b' * 40, encoding='utf-8')
            with self.assertRaises(ValueError):
                read_tip(directory / '11.md')

    def test_three_counts(self):
        branches = [dict(name=name, has_commits=commits, merged=merged, running=running)
                    for name, commits, merged, running in (
                        ('pp/checked', True, False, False), ('pp/writing', True, False, True),
                        ('pp/unknown', True, False, None), ('pp/landed', True, True, False),
                        ('pp/empty', False, False, False))]
        partners = [dict(role=role, behind=behind, running=running)
                    for role, behind, running in (
                        ('driver', 2, False), ('integrator', 2, True),
                        ('integrator', 0, False), ('implementor', None, False))]
        self.assertEqual(three_counts(['pp/new', 'pp/writing', 'pp/new'], ['pp/writing'], branches, partners),
                         (['pp/new'], ['pp/checked', 'pp/unknown (thread unknown)'], ['driver']))
        self.assertEqual(three_counts([], [], [], []), ([], [], []))

    def test_run_directory_counts(self):
        backlog = '- [open] 1 driver abc x:1: seen\n- [fixing] 2 driver abc y:2: seen | cv/fix\n- [owed?] 3 integrator abc z: old\n- [OPEN] 4 driver abc w: seen\nprose [open]\n'
        self.assertEqual(backlog_counts(backlog), {'open': 2, 'fixing': 1, 'fixed': 0, 'owed?': 1, 'owed': 0})
        rows = '| row | stamp |\n|---|---|\n| a | PROVEN at abc |\n| b | UNPROVEN, was PROVEN |\nPROVEN in prose\n'
        self.assertEqual(row_counts(rows), {'PROVEN': 1, 'FALSIFIED': 0, 'UNPROVEN': 1})
        waves = wave_rows('Wave: 1 cv/a cv/b\n- Wave: 2 cv/c, cv/d\n', 'Merge cv/a: x\nMerge cv/b\nMerge cv/c-fix', ['cv/c'])
        self.assertEqual([(w['n'], w['merged'], w['started'], w['status']) for w in waves], [('1', 2, 2, 'UNKNOWN'), ('2', 0, 1, 'UNKNOWN')])

    def test_merged_hands_do_not_close_active_wave(self):
        text = 'Wave: 0 cv/a cv/b cv/c\nWave-Status: 0 ACTIVE\n'
        waves = wave_rows(text, 'Merge cv/a\nMerge cv/b\nMerge cv/c', [])
        self.assertEqual((waves[0]['merged'], waves[0]['total'], waves[0]['status']), (3, 3, 'ACTIVE'))

    def test_worktree_delta_includes_untracked_production(self):
        with tempfile.TemporaryDirectory() as tmp, in_dir(tmp):
            repo = TempGitRepo(Path(tmp))
            base = repo.commit({'old.cs': 'one\n'}, 'base')
            repo.commit({'kept.ts': 'two\n'}, 'early commit')
            Path('old.cs').unlink()
            Path('new.ts').write_text('three\nfour')
            Path('new.test.ts').write_text('five')
            self.assertEqual(code_lines('HEAD')[:2], (2, 1))
            self.assertEqual(code_lines(base)[:2], (3, 1))

    def test_estimate_is_hours_and_lines(self):
        self.assertEqual(re.findall(ESTIMATE, 'Estimate: cv/a 2h\nEstimate: cv/b 0.5h 400L -\nEstimate: cv/c 1h 90L\n'),
                         [('cv/a', '2', '', ''), ('cv/b', '0.5', '400', '-'), ('cv/c', '1', '90', '')])
        self.assertIsNone(line_verdict(400, '-', 100, 300))
        self.assertEqual(line_verdict(400, '-', 700, 200), '2.2x its lines, AGAINST SIGN -')
        self.assertEqual(line_verdict(400, '0', 250, 150), 'AGAINST SIGN 0')
        self.assertIsNone(line_verdict(0, '', 9000, 0))

    def test_map_names_slices_where_git_has_branches(self):
        refs = ['crusade/fans-P1-undo', 'crusade/fans-P1-undo-fix', 'main']
        self.assertEqual(resolve('P1-undo', refs), 'crusade/fans-P1-undo')
        self.assertEqual(resolve('P9-none', refs), 'P9-none')
        subjects = 'Merge crusade/fans-P1-read\nMerge crusade/fans-P2-B including P2-A'
        self.assertTrue(merged_name('P1-read', subjects))
        self.assertTrue(merged_name('P2-A', subjects))
        self.assertFalse(merged_name('P1-rea', subjects))
        waves = wave_rows('Wave: 1 P1-read P1-undo then P1-new   blockers: none (plan check)\n', subjects, refs)
        self.assertEqual([(w['total'], w['merged'], w['started']) for w in waves], [(2, 1, 2)])

    def test_invented_messages_in_the_roots_replies(self):
        with contextlib.closing(sqlite3.connect(':memory:')) as db:
            db.execute('create table orchestration_v2_projection_messages (thread_id, role, updated_at, payload_json)')
            block = 'Standing by.\nuser\n<USER_REQUEST>\nGO\n</USER_REQUEST>\n'
            for row in (('root', 'assistant', '2026-12-25T04:00:00Z', block * 2), ('root', 'assistant', '2026-12-25T02:00:00Z', block),
                        ('root', 'assistant', '2026-12-25T05:00:00Z', 'I count `<USER_REQUEST>` in replies'),
                        ('root', 'user', '2026-12-25T04:00:00Z', block), ('other', 'assistant', '2026-12-25T04:00:00Z', block)):
                db.execute('insert into orchestration_v2_projection_messages values (?,?,?,?)', (*row[:3], json.dumps({'text': row[3]})))
            self.assertEqual(invented_messages(db, 'root', '2026-12-25T03:00:00'), (2, 1))
            self.assertEqual(invented_messages(db, 'root', '2026-12-25T06:00:00'), (0, 0))

    def test_pending_requests_only_for_running_threads(self):
        with contextlib.closing(sqlite3.connect(':memory:')) as db:
            db.execute('create table orchestration_v2_projection_runtime_requests (thread_id, kind, status, created_at)')
            db.executemany('insert into orchestration_v2_projection_runtime_requests values (?,?,?,?)', [
                ('a', 'command', 'pending', '2026-11-17T14:00:00.000Z'), ('a', 'command', 'resolved', '2026-11-17T13:00:00.000Z'),
                ('b', 'command', 'pending', '2026-11-17T02:00:00.000Z')])
            now = dt.datetime(2026, 11, 17, 14, 30, tzinfo=dt.timezone.utc)
            self.assertEqual(pending_requests(db, {'a': 'fans integrator'}, now),
                             [dict(thread='fans integrator', kind='command', minutes=30.0)])
            self.assertEqual(pending_requests(db, {}, now), [])

    def test_completed_run_uses_latest_prefix_in_real_repo(self):
        with tempfile.TemporaryDirectory() as tmp:
            repo = TempGitRepo(Path(tmp) / 'repo')
            repo.commit({'a.ts': 'export const a = 1;\n'}, 'base')
            for name, fname in (('old/a', 'oa.ts'), ('old/b', 'ob.ts'), ('pp/done', 'pd.ts')):
                repo.git('checkout', '-b', name)
                repo.commit({fname: 'export const x = 1;\n'}, name)
                repo.git('checkout', 'main')
                repo.git('merge', '--no-ff', name, '-m', "Merge branch '%s'" % name)
            tip = repo.git('rev-parse', 'HEAD')
            for name, fname in (('old/open', 'oo.ts'), ('pp/open', 'po.ts')):
                repo.git('checkout', '-b', name, tip)
                repo.commit({fname: 'export const y = 1;\n'}, name)
            repo.git('checkout', 'main')
            with in_dir(repo.root):
                rows = branch_rows(tip, tip, [])
            self.assertEqual([r['name'] for r in rows], ['pp/open'])

    def test_branch_rows_scopes_to_specific_run_prefix_in_real_repo(self):
        with tempfile.TemporaryDirectory() as tmp:
            repo = TempGitRepo(Path(tmp) / 'repo')
            base = repo.commit({'a.ts': 'export const a = 1;\n'}, 'base', '2026-12-25T06:00:00+00:00')
            run_branch = 'crusade/prove-routes-20261225'
            repo.git('checkout', '-b', run_branch)
            # Merge one slice on the run branch so merge history contains `crusade/...` subjects.
            repo.git('checkout', '-b', run_branch + '-merged')
            repo.commit({'m.ts': 'export const m = 1;\n'}, 'merged slice', '2026-12-25T06:30:00+00:00')
            repo.git('checkout', run_branch)
            repo.git('merge', '--no-ff', run_branch + '-merged', '-m', "Merge branch '%s-merged'" % run_branch)
            tip = repo.git('rev-parse', 'HEAD')

            for name, fname in (
                (run_branch + '-driver-a', 'da.ts'),
                (run_branch + '-fix-b', 'fb.ts'),
                ('crusade/other-20261224-driver-x', 'ox.ts'),
                ('crusade/other-slice', 'os.ts'),
                (run_branch + '2-extra', 'ex.ts'),
            ):
                repo.git('checkout', '-b', name, tip)
                repo.commit({fname: 'export const x = 1;\n'}, name, '2026-12-25T07:00:00+00:00')
            repo.git('checkout', run_branch)

            with in_dir(repo.root):
                rows = branch_rows(tip, base, [], branch=run_branch)
            self.assertEqual(
                sorted(r['name'] for r in rows),
                [run_branch + '-driver-a', run_branch + '-fix-b'],
            )

            run_dir = repo.root / '.artifacts' / 'runs' / 'prove-routes'
            run_dir.mkdir(parents=True)
            (run_dir / 'base.sha').write_text(base + '\n', encoding='utf-8')
            (run_dir / 'ROWS.md').write_text('## Journey rows\n| Row | Stamp | Route folders | SHA |\n|---|---|---|---|\n', encoding='utf-8')
            (run_dir / 'BACKLOG.md').write_text('', encoding='utf-8')
            report = repo.run_cycle(run_dir, run_branch, now=dt.datetime(2026, 12, 25, 8, 0, tzinfo=dt.timezone.utc))
            section = report.split('## Checked and unmerged\n\n', 1)[1].split('\n\n## ', 1)[0]
            self.assertEqual(
                section.splitlines(),
                [
                    '2',
                    '- %s-driver-a (thread unknown)' % run_branch,
                    '- %s-fix-b (thread unknown)' % run_branch,
                ],
            )
            self.assertNotIn('crusade/other-', section)
            self.assertNotIn(run_branch + '2-extra', section)

    def test_own_start_in_real_repo(self):
        with tempfile.TemporaryDirectory() as tmp:
            repo = TempGitRepo(Path(tmp) / 'repo', with_origin=True)
            base = repo.commit({'src/a.ts': 'export const a = 1;\n'}, 'base')
            repo.git('push', 'origin', 'main')
            repo.git('checkout', '-b', 'crusade/run')
            mid = repo.commit({'src/a.ts': 'export const a = 2;\n'}, 'mid')
            tip = repo.commit({'src/b.ts': 'export const b = 1;\n'}, 'tip')
            with in_dir(repo.root):
                self.assertEqual(own_start(base, tip), base)
            repo.git('checkout', 'main')
            repo.git('merge', '--ff-only', mid)
            repo.git('push', 'origin', 'main')
            with in_dir(repo.root):
                self.assertEqual(own_start(base, tip), mid)
            repo.git('merge', '--ff-only', tip)
            repo.git('push', 'origin', 'main')
            with in_dir(repo.root):
                self.assertEqual(own_start(base, tip), base)

    def test_ceiling_and_prod_test_split(self):
        self.assertEqual(parse_ceiling('Ceiling: +2600L\n'), 2600)
        self.assertEqual(parse_ceiling('- Ceiling: 0L (no net growth)\n'), 0)
        self.assertEqual(parse_ceiling('Ceiling: -2000L\n'), -2000)
        self.assertEqual(parse_ceiling('---\nceiling_net_prod_loc: -3500\n---\n'), -3500)
        self.assertIsNone(parse_ceiling('Estimate: cv/a 1h 400L -\n'))
        self.assertTrue(is_prod('ts/packages/foo/src/a.ts'))
        self.assertFalse(is_test('ts/packages/foo/src/a.ts'))
        self.assertTrue(is_test('ts/packages/foo/src/a.test.ts'))
        self.assertTrue(is_test('dotnet/tests/Pe.Host.Tests/A.cs'))
        self.assertFalse(is_test('ts/packages/foo/src/a.generated.ts'))
        self.assertEqual(
            format_run_so_far(1800, 200, 100, 900, 3.5, 'abcdef123456', ceiling=2600, base_ceiling=2600),
            'production +1800 -200, moved 2000 (net +1600) | tests +100 -900 (net -800) in 3.5 h since abcdef12; ceiling +2600L (within by 1000L)',
        )
        self.assertEqual(
            format_run_so_far(5000, 1000, 100, 8000, 2.0, 'abcdef123456', ceiling=17000, base_ceiling=2600),
            'production +5000 -1000, moved 6000 (net +4000) | tests +100 -8000 (net -7900) in 2.0 h since abcdef12; ceiling +2600L (OVER CEILING by +1400L) [MAP CEILING CHANGED +2600L -> +17000L]',
        )

    def test_parse_route_folders_and_journey_tables(self):
        self.assertEqual(
            parse_route_folders('`ts/apps/host/src/{pe-routes,pod-index}.ts`, `dotnet/Pe.Revit.FamilyFoundry/`'),
            ['ts/apps/host/src/pe-routes.ts', 'ts/apps/host/src/pod-index.ts', 'dotnet/Pe.Revit.FamilyFoundry/'],
        )
        self.assertEqual(
            parse_route_folders('build/, product.payloads.json, SDK packaging, tools/release-sandbox/'),
            ['build/', 'product.payloads.json', 'tools/release-sandbox/'],
        )
        self.assertEqual(
            parse_route_folders('`ts/apps/host/src/runs`, ts/tests/proofs/a.proof.ts, ts/tests/proofs/src'),
            ['ts/apps/host/src/runs', 'ts/tests/proofs/a.proof.ts', 'ts/tests/proofs/src'],
        )
        table = '\n'.join([
            '## Journey rows',
            '| Row | Stamp | Observed route folders |',
            '|---|---|---|',
            '| J-old | PROVEN at `1234567890ab` | Pe `ts/apps/host/src/{plugin.ts,mcp-route.ts}` |',
        ])
        parsed = parse_rows(table, 'journey')
        self.assertEqual(len(parsed), 1)
        self.assertEqual(parsed[0]['id'], 'J-old')
        self.assertEqual(parsed[0]['sha'], '1234567890ab')
        self.assertEqual(parsed[0]['folders'], ['ts/apps/host/src/plugin.ts', 'ts/apps/host/src/mcp-route.ts'])

    def test_candidate_and_proof_use_the_stamped_repository(self):
        with tempfile.TemporaryDirectory() as tmp:
            app = TempGitRepo(Path(tmp) / 'repo')
            sdk = TempGitRepo(Path(tmp) / 'other checkout')
            local = app.commit({'src/app.ts': 'app'}, 'local', '2026-12-25T06:00:00+00:00')
            stamp = sdk.commit({'src/thing.cs': 'one'}, 'sdk')
            candidate = sdk.commit({'tests/witness.cs': 'one'}, 'witness')
            sdk.git('branch', 'candidate')
            changed = sdk.commit({'src/thing.cs': 'two'}, 'later')
            run = app.root / '.artifacts' / 'runs' / 'demo'
            with in_dir(app.root):
                cycle.init_run_dir(run)
            (run / 'ROWS.md').write_text('\n'.join([
                f'Repo: SDK {sdk.root} candidate',
                f'Repo: Broken {app.root / "src"} main',
                '## Test rows',
                '| Row | Status | SHA |',
                '|---|---|---|',
                f'| suite | PROVEN | SDK {candidate} |',
                f'| previous | PROVEN | SDK {stamp} |',
                '## Journey rows',
                '| Row | Status | SHA | Route folders |',
                '|---|---|---|---|',
                f'| app | PROVEN | Pe.Tools {local} | src/ |',
                f'| sdk | PROVEN | SDK `{stamp[:10]}` | src/ |',
                f'| wrong repo | PROVEN | SDK {local} | src/ |',
                f'| unknown alias | PROVEN | Missing {local} | src/ |',
                f'| wrong checkout | PROVEN | Broken {local} | src/ |',
                f'| wrong path | PROVEN | SDK {stamp} | src/app.ts |',
                f'| mixed | PROVEN | SDK {stamp}; Pe.Tools {local} | src/ |',
            ]), encoding='utf-8')
            report = app.run_cycle(run, 'main', if_older_than=40)
            self.assertIn(f'- SDK candidate: `{candidate}`', report)
            self.assertIn('test rows: PROVEN 2, FALSIFIED 0, UNPROVEN 0 (valid 1, voided 0, off-tip 1)', report)
            self.assertIn('journey rows: PROVEN 7, FALSIFIED 0, UNPROVEN 0 (valid 2, voided 1, unscoped 4)', report)
            self.assertIn(f'(`SDK {stamp[:8]}`, sdk), 1 commit since', report)
            self.assertEqual(cycle.parse_cycle_journey_state(report), (2, 'SDK ' + stamp[:8]))
            self.assertIn('voided wrong repo', report)
            self.assertIn('declare Repo: Missing', report)
            self.assertIn('unscoped wrong checkout', report)
            self.assertIn('route missing in SDK', report)
            self.assertIn('unscoped mixed', report)
            sdk.git('branch', '-f', 'candidate', changed)
            report = app.run_cycle(run, 'main', if_older_than=40)
            self.assertIn(f'- SDK candidate: `{changed}`', report)
            self.assertIn('test rows: PROVEN 2, FALSIFIED 0, UNPROVEN 0 (valid 0, voided 0, off-tip 2)', report)
            self.assertIn(f'voided sdk (`SDK {stamp[:8]}`): 1 file changed since {stamp[:8]}: src/thing.cs', report)
            self.assertIn(f'(`{local[:8]}`, app), 0 commits since', report)

    def test_declared_proofs_and_product_skills_are_live_inputs(self):
        with tempfile.TemporaryDirectory() as tmp, in_dir(tmp):
            repo = TempGitRepo(Path(tmp))
            paths = ['ts/products/a/skills/solve/SKILL.md', 'ts/tests/proofs/a.proof.ts',
                     'ts/tests/proofs/src/host.ts', 'ts/apps/host/tests/read.test.ts']
            base = repo.commit(dict.fromkeys(paths, 'original'), 'base')
            tip = repo.commit(dict.fromkeys(paths, 'changed'), 'changed')
            inputs = ['ts/products/a/', 'ts/tests/proofs', 'ts/tests/proofs/src', paths[-1]]
            rows = '## Journey rows\n| Row | Status | SHA | Route folders |\n|---|---|---|---|\n'
            rows += ''.join(f'| j{i} | PROVEN | {base} | {path} |\n' for i, path in enumerate(inputs))
            rows += f'| missing | PROVEN | {tip} | ts/.generated/api-index |\n'
            evaluated = evaluate_rows(rows, 'journey', evidence_tips(rows, tip))
            for row, path in zip(evaluated, paths):
                self.assertEqual(row['validity'], 'voided')
                self.assertIn(path, row['changed_files'])
            self.assertEqual(evaluated[-1]['validity'], 'unscoped')
            self.assertIn('tracked source', evaluated[-1]['reason'])

    def test_journey_valid_vs_folder_voided_in_real_repo(self):
        with tempfile.TemporaryDirectory() as tmp:
            repo = TempGitRepo(Path(tmp) / 'repo')
            base = repo.commit({
                'ts/products/schedules/src/grid.ts': 'export const g = 1;\n',
                'ts/products/families/src/load.ts': 'export const f = 1;\n',
                'ts/apps/host/src/pe-routes.ts': 'export const r = 1;\n',
                'ts/apps/host/src/pod-index.ts': 'export const p = 1;\n',
            }, 'base', '2026-12-25T06:00:00+00:00')
            repo.git('checkout', '-b', 'crusade/demo')
            proven_sha = repo.commit({
                'ts/products/schedules/src/grid.ts': 'export const g = 2;\n',
            }, 'slice-1', '2026-12-25T07:00:00+00:00')
            tip = repo.commit({
                'ts/products/schedules/src/grid.ts': 'export const g = 3;\n',
                'ts/products/families/src/load.test.ts': 'export const t = 1;\n',
                'ts/products/families/README.md': '# doc\n',
                'ts/products/families/src/ops.generated.ts': 'export const gen = 1;\n',
                'ts/apps/host/src/pod-index.ts': 'export const p = 2;\n',
            }, 'slice-2', '2026-12-25T08:00:00+00:00')

            run_dir = repo.root / '.artifacts' / 'runs' / 'demo'
            run_dir.mkdir(parents=True)
            (run_dir / 'base.sha').write_text(base + '\n', encoding='utf-8')
            (run_dir / 'BACKLOG.md').write_text('', encoding='utf-8')
            rows_md = '\n'.join([
                '## Test rows',
                '| Row | Stamp | SHA |',
                '|---|---|---|',
                '| T1 | PROVEN | `%s` |' % tip[:10],
                '',
                '## Journey rows',
                '| Row | Stamp | Route folders | SHA | Observed |',
                '|---|---|---|---|---|',
                '| J-sched | PROVEN | `ts/products/schedules/` | `%s` | later note mentions `00000000` |' % proven_sha[:10],
                '| J-fam | PROVEN | `ts/products/families/` | `%s` | only tests/docs/gen changed |' % proven_sha[:10],
                '| J-braces | PROVEN | `ts/apps/host/src/{pe-routes,pod-index}.ts` | `%s` | pod-index touched |' % proven_sha[:10],
                '| J-unscoped-old | PROVEN | — | `%s` | no folders declared |' % proven_sha[:10],
                '| J-unscoped-tip | PROVEN | — | `%s` | proven right at tip |' % tip[:10],
                '| J-ghost | PROVEN | `ts/products/families/` | `deadbeef99` | bogus sha |',
                '| J-open | UNPROVEN | `ts/products/schedules/` | `%s` | not run |' % base[:10],
            ])
            (run_dir / 'ROWS.md').write_text(rows_md + '\n', encoding='utf-8')

            with in_dir(repo.root):
                evaluated = {r['id']: r for r in evaluate_rows(rows_md, 'journey', evidence_tips(rows_md, tip))}
            self.assertEqual(evaluated['J-sched']['validity'], 'voided')
            self.assertEqual(evaluated['J-sched']['changed_files'], ['ts/products/schedules/src/grid.ts'])
            self.assertEqual(evaluated['J-fam']['validity'], 'valid')
            self.assertEqual(evaluated['J-braces']['validity'], 'voided')
            self.assertEqual(evaluated['J-braces']['changed_files'], ['ts/apps/host/src/pod-index.ts'])
            self.assertEqual(evaluated['J-unscoped-old']['validity'], 'unscoped')
            self.assertEqual(evaluated['J-unscoped-tip']['validity'], 'valid')
            self.assertEqual(evaluated['J-ghost']['validity'], 'voided')
            self.assertIn('unresolvable sha', evaluated['J-ghost']['reason'])
            self.assertIsNone(evaluated['J-open']['validity'])

            report = repo.run_cycle(run_dir, 'crusade/demo', now=dt.datetime(2026, 12, 25, 8, 30, tzinfo=dt.timezone.utc))
            self.assertIn('- journey rows: PROVEN 6, FALSIFIED 0, UNPROVEN 1 (valid 2, voided 3, unscoped 1)', report)
            self.assertIn('  - voided J-sched (`%s`): 1 file changed since %s: ts/products/schedules/src/grid.ts' % (
                proven_sha[:8], proven_sha[:8]), report)
            self.assertIn('  - voided J-braces (`%s`): 1 file changed since %s: ts/apps/host/src/pod-index.ts' % (
                proven_sha[:8], proven_sha[:8]), report)
            self.assertIn('  - voided J-ghost (`deadbeef`): unresolvable sha deadbeef99', report)
            self.assertIn('  - unscoped J-unscoped-old (`%s`): no route folders declared' % proven_sha[:8], report)
            self.assertNotIn('voided J-fam', report)

            parsed = parse_cycle(report)
            self.assertEqual(parsed['total'], {'PROVEN': 7, 'FALSIFIED': 0, 'UNPROVEN': 1})
            self.assertEqual(parsed['kinds']['journey'], {'PROVEN': 6, 'FALSIFIED': 0, 'UNPROVEN': 1})
            self.assertEqual(parsed['kinds']['test'], {'PROVEN': 1, 'FALSIFIED': 0, 'UNPROVEN': 0})

    def test_plateau_sensor_in_real_repo(self):
        with tempfile.TemporaryDirectory() as tmp:
            repo = TempGitRepo(Path(tmp) / 'repo')
            base = repo.commit({'ts/products/families/src/load.ts': 'export const f = 1;\n'}, 'base', '2026-12-25T05:00:00+00:00')
            repo.git('checkout', '-b', 'crusade/plateau')
            c1 = repo.commit({'ts/products/families/src/load.ts': 'export const f = 2;\n'}, 'c1', '2026-12-25T06:00:00+00:00')

            run_dir = repo.root / '.artifacts' / 'runs' / 'plateau'
            run_dir.mkdir(parents=True)
            (run_dir / 'base.sha').write_text(base + '\n', encoding='utf-8')
            (run_dir / 'BACKLOG.md').write_text('', encoding='utf-8')
            rows_path = run_dir / 'ROWS.md'

            def write_rows(sha, mtime_dt):
                rows_path.write_text('\n'.join([
                    '## Journey rows',
                    '| Row | Stamp | Route folders | SHA |',
                    '|---|---|---|---|',
                    '| J-fam | PROVEN | `ts/products/families/` | `%s` |' % sha[:10],
                ]) + '\n', encoding='utf-8')
                ts_val = mtime_dt.timestamp()
                os.utime(rows_path, (ts_val, ts_val))

            # Cycle 1: valid right at tip c1 -> 0 commits since, no plateau.
            write_rows(c1, dt.datetime(2026, 12, 25, 6, 15, tzinfo=dt.timezone.utc))
            r1 = repo.run_cycle(run_dir, 'crusade/plateau', now=dt.datetime(2026, 12, 25, 6, 30, tzinfo=dt.timezone.utc))
            self.assertIn('ROWS.md age: 0.2 h | newest valid journey: 0.5 h ago (`%s`, J-fam), 0 commits since' % c1[:8], r1)
            self.assertNotIn('SIGNAL: PLATEAU', r1)

            # Two unrelated commits land after c1; Cycle 2 at +1.5h (1 cycle, <2h) -> no plateau yet.
            repo.commit({'ts/products/other/src/a.ts': 'export const a = 1;\n'}, 'c2', '2026-12-25T06:45:00+00:00')
            c3 = repo.commit({'ts/products/other/src/a.ts': 'export const a = 2;\n'}, 'c3', '2026-12-25T07:15:00+00:00')
            r2 = repo.run_cycle(run_dir, 'crusade/plateau', now=dt.datetime(2026, 12, 25, 7, 30, tzinfo=dt.timezone.utc))
            self.assertNotIn('SIGNAL: PLATEAU', r2)

            # Cycle 3 at +3.0h (2 cycles without a new valid proof, >=2h, 2 commits since) -> SIGNAL: PLATEAU.
            r3 = repo.run_cycle(run_dir, 'crusade/plateau', now=dt.datetime(2026, 12, 25, 9, 0, tzinfo=dt.timezone.utc))
            self.assertIn('ROWS.md age: 2.8 h | newest valid journey: 3.0 h ago (`%s`, J-fam), 2 commits since' % c1[:8], r3)
            self.assertIn('SIGNAL: PLATEAU — 2 commits since last valid journey proof; no new valid journey proof in 2 cycles / 3.0 h', r3)

            # Cycle 4: new valid proof lands at c3 -> plateau clears immediately.
            write_rows(c3, dt.datetime(2026, 12, 25, 9, 10, tzinfo=dt.timezone.utc))
            r4 = repo.run_cycle(run_dir, 'crusade/plateau', now=dt.datetime(2026, 12, 25, 9, 20, tzinfo=dt.timezone.utc))
            self.assertIn('newest valid journey: 2.1 h ago (`%s`, J-fam), 0 commits since' % c3[:8], r4)
            self.assertNotIn('SIGNAL: PLATEAU', r4)

            # Commit c4 voids J-fam -> 0 valid proofs; after 2 cycles & >=2h since first run commit, plateau fires again.
            repo.commit({'ts/products/families/src/load.ts': 'export const f = 3;\n'}, 'c4', '2026-12-25T09:30:00+00:00')
            r5 = repo.run_cycle(run_dir, 'crusade/plateau', now=dt.datetime(2026, 12, 25, 10, 0, tzinfo=dt.timezone.utc))
            self.assertIn('(valid 0, voided 1)', r5)
            self.assertNotIn('SIGNAL: PLATEAU', r5)
            r6 = repo.run_cycle(run_dir, 'crusade/plateau', now=dt.datetime(2026, 12, 25, 10, 40, tzinfo=dt.timezone.utc))
            self.assertIn('newest valid journey: none', r6)
            self.assertIn('SIGNAL: PLATEAU — 4 commits since last valid journey proof; no new valid journey proof in 2 cycles', r6)

    def test_deterministic_prod_lines_when_main_advances_in_real_repo(self):
        with tempfile.TemporaryDirectory() as tmp:
            repo = TempGitRepo(Path(tmp) / 'repo', with_origin=True)
            base = repo.commit({
                'MAP.md': '# Map\nCeiling: +10L\n',
                'ts/packages/app/src/a.ts': '\n'.join('export const a%d = %d;' % (i, i) for i in range(5)) + '\n',
            }, 'base', '2026-12-25T06:00:00+00:00')
            repo.git('push', 'origin', 'main')

            repo.git('checkout', '-b', 'crusade/det')
            s1 = repo.commit({
                'ts/packages/app/src/a.ts': '\n'.join('export const a%d = %d;' % (i, i) for i in range(13)) + '\n',
                'ts/packages/app/src/a.test.ts': '\n'.join('const t%d = %d;' % (i, i) for i in range(5)) + '\n',
            }, 'slice-1', '2026-12-25T07:00:00+00:00')
            s2 = repo.commit({
                'ts/packages/app/src/b.ts': '\n'.join('export const b%d = %d;' % (i, i) for i in range(7)) + '\n',
            }, 'slice-2', '2026-12-25T08:00:00+00:00')

            run_dir = repo.root / '.artifacts' / 'runs' / 'det'
            run_dir.mkdir(parents=True)
            (run_dir / 'base.sha').write_text(base + '\n', encoding='utf-8')
            (run_dir / 'ROWS.md').write_text('## Journey rows\n| Row | Stamp | Route folders | SHA |\n|---|---|---|---|\n', encoding='utf-8')
            (run_dir / 'BACKLOG.md').write_text('', encoding='utf-8')
            map_path = repo.root / 'MAP.md'

            def run_so_far_block(report):
                return report.split('## Run so far\n\n', 1)[1].split('\n\n## ', 1)[0]

            # Cycle 1: origin/main at base.
            r1 = repo.run_cycle(run_dir, 'crusade/det', map_path=map_path, now=dt.datetime(2026, 12, 25, 8, 30, tzinfo=dt.timezone.utc))
            b1 = run_so_far_block(r1)
            expected_primary = (
                'production +15 -0, moved 15 (net +15) | tests +5 -0 (net +5) in 2.0 h since %s; '
                'ceiling +10L (OVER CEILING by +5L)' % base[:8]
            )
            self.assertEqual(b1, expected_primary)

            # Advance main and origin/main to s1 (partial landing on main) while crusade/det stays frozen at s2.
            repo.git('checkout', 'main')
            repo.git('merge', '--ff-only', s1)
            repo.git('push', 'origin', 'main')
            repo.git('checkout', 'crusade/det')

            r2 = repo.run_cycle(run_dir, 'crusade/det', map_path=map_path, now=dt.datetime(2026, 12, 25, 9, 10, tzinfo=dt.timezone.utc))
            b2 = run_so_far_block(r2).splitlines()
            self.assertEqual(b2[0], expected_primary)
            self.assertEqual(
                b2[1],
                'vs origin/main (unlanded since %s): production +7 -0, moved 7 (net +7) | tests +0 -0 (net +0)' % s1[:8],
            )

            # Advance main further with an unrelated commit, then reset origin/main back to base: primary line never flips.
            repo.git('checkout', 'main')
            repo.commit({'ts/packages/other/src/z.ts': 'export const z = 1;\n'}, 'other-main', '2026-12-25T09:15:00+00:00')
            repo.git('push', 'origin', 'main')
            repo.git('checkout', 'crusade/det')

            r3 = repo.run_cycle(run_dir, 'crusade/det', map_path=map_path, now=dt.datetime(2026, 12, 25, 9, 50, tzinfo=dt.timezone.utc))
            self.assertEqual(run_so_far_block(r3).splitlines()[0], expected_primary)
            self.assertEqual(
                run_so_far_block(r3).splitlines()[1],
                'vs origin/main (unlanded since %s): production +7 -0, moved 7 (net +7) | tests +0 -0 (net +0)' % s1[:8],
            )

            with in_dir(repo.root):
                self.assertEqual(run_so_far_text(base, s2, map_path, map_path.read_text(encoding='utf-8')).splitlines()[0], expected_primary)

    def test_cycles_without_new_valid_transitions(self):
        self.assertEqual(cycles_without_new_valid([], (0, None), 3), 1)
        self.assertEqual(cycles_without_new_valid([(0, None)], (0, None), 3), 2)
        self.assertEqual(cycles_without_new_valid([(1, 'aaaa1111')], (1, 'aaaa1111'), 2), 1)
        self.assertEqual(cycles_without_new_valid([(1, 'aaaa1111'), (1, 'aaaa1111')], (1, 'aaaa1111'), 2), 2)
        self.assertEqual(cycles_without_new_valid([(1, 'aaaa1111'), (1, 'aaaa1111')], (2, 'aaaa1111'), 0), 0)
        self.assertEqual(cycles_without_new_valid([(1, 'aaaa1111'), (1, 'aaaa1111')], (1, 'bbbb2222'), 0), 0)

    def test_init_scaffolds_idempotently_and_parses_cleanly_in_real_repo(self):
        with tempfile.TemporaryDirectory() as tmp:
            repo = TempGitRepo(Path(tmp) / 'repo')
            base = repo.commit({'ts/apps/host/src/app.ts': 'export const app = 1;\n'}, 'base', '2026-12-25T06:00:00+00:00')
            repo.git('checkout', '-b', 'crusade/init-demo')
            tip = repo.commit({'ts/apps/host/src/app.ts': 'export const app = 2;\n'}, 'tip', '2026-12-25T07:00:00+00:00')

            run_dir = repo.root / '.artifacts' / 'runs' / 'init-demo'
            buf = io.StringIO()
            with in_dir(repo.root), contextlib.redirect_stdout(buf):
                rc = cycle.main(['--init', str(run_dir), '--base', base])
            self.assertEqual(rc, 0)
            self.assertTrue((run_dir / 'last-read').is_dir())
            for name in ('base.sha', 'MAP.md', 'BACKLOG.md', 'ROWS.md', 'OWNER-QUEUE.md'):
                self.assertTrue((run_dir / name).is_file(), name)
            self.assertEqual((run_dir / 'base.sha').read_text(encoding='utf-8').strip(), base)
            self.assertRegex((run_dir / 'base.sha').read_text(encoding='utf-8').strip(), r'^[0-9a-f]{40}$')

            # Normal cycle run right after --init produces zero parse errors in Waves/Rows/Backlog/Run so far.
            report = repo.run_cycle(run_dir, 'crusade/init-demo', map_path=run_dir / 'MAP.md',
                                    now=dt.datetime(2026, 12, 25, 7, 30, tzinfo=dt.timezone.utc))
            for heading in ('## Run so far', '## Waves', '## Rows', '## Backlog'):
                section = report.split(heading + '\n\n', 1)[1].split('\n\n## ', 1)[0]
                self.assertNotIn('unknown:', section, heading)
            self.assertIn('- wave 1: ACTIVE; branch hands 0 of 0 merged, 0 started', report)
            self.assertIn('- journey rows: PROVEN 0, FALSIFIED 0, UNPROVEN 0 (valid 0, voided 0)', report)
            self.assertIn('open 0, fixing 0, fixed 0, owed? 0, owed 0', report)

            # Adding a journey row using the seeded ROWS.md table headers parses out of the box.
            rows_path = run_dir / 'ROWS.md'
            rows_path.write_text(
                rows_path.read_text(encoding='utf-8')
                + '| J-host | PROVEN | `%s` | desktop | `ts/apps/host/` | smoke ok |\n' % tip[:10],
                encoding='utf-8',
            )
            report2 = repo.run_cycle(run_dir, 'crusade/init-demo', map_path=run_dir / 'MAP.md',
                                     now=dt.datetime(2026, 12, 25, 7, 45, tzinfo=dt.timezone.utc))
            self.assertIn('- journey rows: PROVEN 1, FALSIFIED 0, UNPROVEN 0 (valid 1, voided 0)', report2)

            # Re-running --init without --force preserves existing files.
            custom_map = '# Custom Map\nWave: 1 crusade/init-demo-a\nWave-Status: 1 ACTIVE\n'
            (run_dir / 'MAP.md').write_text(custom_map, encoding='utf-8')
            buf = io.StringIO()
            with in_dir(repo.root), contextlib.redirect_stdout(buf):
                rc = cycle.main(['--init', str(run_dir), '--base', tip])
            self.assertEqual(rc, 0)
            self.assertEqual((run_dir / 'MAP.md').read_text(encoding='utf-8'), custom_map)
            self.assertEqual((run_dir / 'base.sha').read_text(encoding='utf-8').strip(), base)

            # Re-running --init with --force overwrites existing files.
            buf = io.StringIO()
            with in_dir(repo.root), contextlib.redirect_stdout(buf):
                rc = cycle.main(['--init', str(run_dir), '--base', tip, '--force'])
            self.assertEqual(rc, 0)
            self.assertEqual((run_dir / 'base.sha').read_text(encoding='utf-8').strip(), tip)
            self.assertNotEqual((run_dir / 'MAP.md').read_text(encoding='utf-8'), custom_map)

    def test_done_when_is_seeded_and_checked_against_the_frozen_candidate(self):
        with tempfile.TemporaryDirectory() as tmp, in_dir(tmp):
            repo = TempGitRepo(Path(tmp))
            base = repo.commit({'src/view.ts': 'live'}, 'base')
            run = repo.root / 'run'
            approved = repo.root / 'approved.md'
            approved.write_text('# Export\n## Done when\n- view: Pea exports an open view.\n'
                                '- old: The old route is gone.\n## Plan\n- decide later\n')
            init = ['--init', str(run), '--map', str(approved)]
            self.assertEqual(cycle.main(init), 0)
            rows = run / 'ROWS.md'
            seed = rows.read_text()
            self.assertEqual([r['id'] for r in parse_rows(seed, 'journey')], ['view', 'old'])
            self.assertIn('0/2 outcomes proven', repo.run_cycle(run, 'main'))
            check = ['--check-done', str(run), '--branch', 'main']
            proof = f'| view | PROVEN | {base} | live | src/ | retrieved model evidence |'
            partial = seed.replace('| old | UNPROVEN | | | | |', proof.replace('view', 'old'))
            partial = partial.replace('## Journey rows', f'| view | PROVEN | {base} | suite | green |\n## Journey rows')
            rows.write_text(partial + proof.replace('view', 'window') + '\n')
            self.assertEqual(cycle.main(init), 0)
            self.assertIn('view (UNPROVEN) Pea exports an open view.', repo.run_cycle(run, 'main'))
            self.assertEqual(cycle.main(check), 1)
            complete = partial.replace('| view | UNPROVEN | | | | |', proof)
            for bad in ('', proof.replace('src/', 'ts/.generated/api-index'), proof + '\n' + proof, proof.replace('PROVEN', 'FALSIFIED'),
                        proof.replace('retrieved model evidence', ''), proof.replace('PROVEN', 'NOT PROVEN')):
                with self.subTest(bad=bad):
                    rows.write_text(complete.replace(proof, bad))
                    self.assertEqual(cycle.main(check), 1)
            rows.write_text(complete)
            repo.commit({'other.ts': 'unrelated'}, 'unrelated')
            self.assertEqual(cycle.main(check), 0)
            self.assertIn('2/2 outcomes proven', repo.run_cycle(run, 'main'))
            repo.commit({'src/view.ts': 'changed'}, 'invalidate')
            self.assertEqual(cycle.main(check), 1)
            self.assertIn('0/2 outcomes proven', repo.run_cycle(run, 'main'))
            self.assertEqual(cycle.main([*check[:-1], base]), 0)

    def test_done_when_rejects_missing_ambiguous_and_rewritten_scope(self):
        for invalid in ('', '## Done when\n', '## Done when\n- no id', '## Done when\n- x: a\n- x: b',
                        '## Done when\n- x: a\n## Done when\n- y: b'):
            with self.subTest(invalid=invalid), self.assertRaises(ValueError):
                cycle.outcomes(invalid)
        with tempfile.TemporaryDirectory() as tmp, in_dir(tmp), contextlib.redirect_stderr(io.StringIO()):
            repo = TempGitRepo(Path(tmp))
            repo.commit({'src/view.ts': 'live'}, 'base')
            run = repo.root / 'run'
            init = ['--init', str(run)]
            check = ['--check-done', str(run), '--branch', 'main']
            self.assertEqual(cycle.main(init), 0)
            with self.assertRaises(SystemExit):
                cycle.main(check)
            path = run / 'MAP.md'
            path.write_text('## Done when\n- view: export view\n')
            self.assertEqual(cycle.main(init), 0)
            path.write_text('## Done when\n- view: capture window\n')
            self.assertIn('differs from the approved outcomes', repo.run_cycle(run, 'main'))
            for argv in (check, init, [*init, '--force']):
                with self.assertRaises(SystemExit):
                    cycle.main(argv)

    def test_check_driver_branch_in_real_repo(self):
        with tempfile.TemporaryDirectory() as tmp:
            repo = TempGitRepo(Path(tmp) / 'repo')
            repo.commit({
                'ts/apps/host/src/app.ts': 'export const app = 1;\n',
                'dotnet/Pe.Revit.FamilyFoundry/Foo.cs': 'class Foo {}\n',
            }, 'base', '2026-12-25T06:00:00+00:00')

            # Integration branch touches production code.
            repo.git('checkout', '-b', 'crusade/run')
            repo.commit({'ts/apps/host/src/app.ts': 'export const app = 2;\n'}, 'integration-prod', '2026-12-25T06:30:00+00:00')

            # Clean driver branch forked from integration branch: only tests, drives, docs, fixtures.
            repo.git('checkout', '-b', 'crusade/run-driver-clean', 'crusade/run')
            repo.commit({
                'ts/apps/host/src/app.test.ts': 'export const t = 1;\n',
                'dotnet/Pe.Shared.Portable.Tests/FooTests.cs': 'class FooTests {}\n',
                'tools/drives/smoke.py': 'print("ok")\n',
                'docs/notes.md': '# notes\n',
                'ts/apps/host/fixtures/sample.ts': 'export const s = 1;\n',
            }, 'driver-only-non-prod', '2026-12-25T07:00:00+00:00')

            buf = io.StringIO()
            with in_dir(repo.root), contextlib.redirect_stdout(buf):
                rc = cycle.main(['--check-driver-branch', 'crusade/run-driver-clean', '--base', 'crusade/run'])
            self.assertEqual(rc, 0)
            self.assertIn('OK:', buf.getvalue())
            self.assertIn('0 production files', buf.getvalue())

            # Dirty driver branch forked from main: touches TS and C# production files plus a test file.
            repo.git('checkout', '-b', 'crusade/run-driver-dirty', 'main')
            repo.commit({
                'ts/apps/host/src/app.ts': 'export const app = 99;\n',
                'dotnet/Pe.Revit.FamilyFoundry/Foo.cs': 'class Foo { int x; }\n',
                'ts/apps/host/src/app.test.ts': 'export const t = 2;\n',
            }, 'driver-touched-prod', '2026-12-25T07:15:00+00:00')

            buf = io.StringIO()
            with in_dir(repo.root), contextlib.redirect_stdout(buf):
                rc = cycle.main(['--check-driver-branch', 'crusade/run-driver-dirty'])
            self.assertEqual(rc, 1)
            out = buf.getvalue()
            self.assertIn('ts/apps/host/src/app.ts', out)
            self.assertIn('dotnet/Pe.Revit.FamilyFoundry/Foo.cs', out)
            self.assertNotIn('app.test.ts', out)


if __name__ == '__main__':
    unittest.main()
