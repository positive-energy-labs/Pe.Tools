"""Small deterministic checks for the cycle report's pure decisions."""
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch

from cycle import (backlog_counts, branch_rows, format_run_so_far, invented_messages, merged_name, next_n, own_start, parse_ceiling,
                   pending_requests, read_tip, resolve, row_counts, three_counts, wave_rows)
import datetime as dt
import json
import sqlite3
from pulse import ESTIMATE, is_prod, is_test, line_verdict
import re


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
                        ('driver', 2, False), ('purger', 2, True),
                        ('integrator', 0, False), ('implementor', None, False))]
        self.assertEqual(three_counts(['pp/new', 'pp/writing', 'pp/new'], ['pp/writing'], branches, partners),
                         (['pp/new'], ['pp/checked', 'pp/unknown (thread unknown)'], ['driver']))
        self.assertEqual(three_counts([], [], [], []), ([], [], []))

    def test_run_directory_counts(self):
        backlog = '- [open] 1 driver abc x:1: seen\n- [fixing] 2 purger abc y:2: seen | cv/fix\n- [owed?] 3 integrator abc z: old\n- [OPEN] 4 driver abc w: seen\nprose [open]\n'
        self.assertEqual(backlog_counts(backlog), {'open': 2, 'fixing': 1, 'fixed': 0, 'owed?': 1, 'owed': 0})
        rows = '| row | stamp |\n|---|---|\n| a | PROVEN at abc |\n| b | UNPROVEN, was PROVEN |\nPROVEN in prose\n'
        self.assertEqual(row_counts(rows), {'PROVEN': 1, 'FALSIFIED': 0, 'UNPROVEN': 1})
        waves = wave_rows('Wave: 1 cv/a cv/b\n- Wave: 2 cv/c, cv/d\n', 'Merge cv/a: x\nMerge cv/b\nMerge cv/c-fix', ['cv/c'])
        self.assertEqual([(w['n'], w['merged'], w['started'], w['status']) for w in waves], [('1', 2, 2, 'UNKNOWN'), ('2', 0, 1, 'UNKNOWN')])

    def test_merged_hands_do_not_close_active_wave(self):
        text = 'Wave: 0 cv/a cv/b cv/c\nWave-Status: 0 ACTIVE\n'
        waves = wave_rows(text, 'Merge cv/a\nMerge cv/b\nMerge cv/c', [])
        self.assertEqual((waves[0]['merged'], waves[0]['total'], waves[0]['status']), (3, 3, 'ACTIVE'))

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
        db = sqlite3.connect(':memory:')
        db.execute('create table orchestration_v2_projection_messages (thread_id, role, updated_at, payload_json)')
        block = 'Standing by.\nuser\n<USER_REQUEST>\nGO\n</USER_REQUEST>\n'
        for row in (('root', 'assistant', '2026-12-25T04:00:00Z', block * 2), ('root', 'assistant', '2026-12-25T02:00:00Z', block),
                    ('root', 'assistant', '2026-12-25T05:00:00Z', 'I count `<USER_REQUEST>` in replies'),
                    ('root', 'user', '2026-12-25T04:00:00Z', block), ('other', 'assistant', '2026-12-25T04:00:00Z', block)):
            db.execute('insert into orchestration_v2_projection_messages values (?,?,?,?)', (*row[:3], json.dumps({'text': row[3]})))
        self.assertEqual(invented_messages(db, 'root', '2026-12-25T03:00:00'), (2, 1))
        self.assertEqual(invented_messages(db, 'root', '2026-12-25T06:00:00'), (0, 0))

    def test_pending_requests_only_for_running_threads(self):
        db = sqlite3.connect(':memory:')
        db.execute('create table orchestration_v2_projection_runtime_requests (thread_id, kind, status, created_at)')
        db.executemany('insert into orchestration_v2_projection_runtime_requests values (?,?,?,?)', [
            ('a', 'command', 'pending', '2026-11-17T14:00:00.000Z'), ('a', 'command', 'resolved', '2026-11-17T13:00:00.000Z'),
            ('b', 'command', 'pending', '2026-11-17T02:00:00.000Z')])
        now = dt.datetime(2026, 11, 17, 14, 30, tzinfo=dt.timezone.utc)
        self.assertEqual(pending_requests(db, {'a': 'fans integrator'}, now),
                         [dict(thread='fans integrator', kind='command', minutes=30.0)])
        self.assertEqual(pending_requests(db, {}, now), [])

    def test_completed_run_uses_latest_prefix(self):
        with patch('cycle.git', side_effect=['pp/open\nold/open',
                                            'Merge pp/done\nMerge old/a\nMerge old/b']):
            rows = branch_rows('tip', 'tip', [])
        self.assertEqual([r['name'] for r in rows], ['pp/open'])

    def test_own_start_leaves_out_what_main_brought(self):
        for fork, common, start in (('fork', 'base', 'fork'), ('base', 'base', 'base'), ('tip', 'base', 'base'), ('older', 'older', 'base')):
            with self.subTest(fork), patch('cycle.git', side_effect=[fork, common]):
                self.assertEqual(own_start('base', 'tip'), start)

    def test_ceiling_and_prod_test_split(self):
        self.assertEqual(parse_ceiling('Ceiling: +2600L\n'), 2600)
        self.assertEqual(parse_ceiling('- Ceiling: 0L (no net growth)\n'), 0)
        self.assertEqual(parse_ceiling('Ceiling: -2000L\n'), -2000)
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


if __name__ == '__main__':
    unittest.main()
