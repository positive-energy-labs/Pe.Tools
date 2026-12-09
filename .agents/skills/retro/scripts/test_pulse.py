"""Regression tests for pulse.py using a real temporary git repository."""
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest

PULSE = Path(__file__).resolve().with_name('pulse.py')


def git(cwd, *args):
    p = subprocess.run(['git', *args], cwd=cwd, capture_output=True, text=True, encoding='utf-8')
    if p.returncode != 0:
        raise AssertionError('git %s failed (%d): %s' % (' '.join(args), p.returncode, p.stderr))
    return p.stdout.strip()


def run_pulse(cwd, *args):
    p = subprocess.run([sys.executable, str(PULSE), *args], cwd=cwd, capture_output=True, text=True, encoding='utf-8')
    if p.returncode not in (0, 1):
        raise AssertionError('pulse %s failed (%d): %s\n%s' % (' '.join(args), p.returncode, p.stdout, p.stderr))
    return p.stdout


class PulseMergedSliceTests(unittest.TestCase):
    def _build_repo(self, root):
        git(root, 'init', '-b', 'main')
        git(root, 'config', 'user.email', 'test@example.com')
        git(root, 'config', 'user.name', 'Test')
        (root / 'app.ts').write_text('export const v = 0;\n', encoding='utf-8')
        git(root, 'add', 'app.ts')
        git(root, 'commit', '-m', 'init')
        run_base = git(root, 'rev-parse', 'HEAD')

        # Integration branch cut from main (same shape as crusade/<run>).
        git(root, 'checkout', '-b', 'crusade/demo')

        # slice-a: prefixed branch merged before `prev`, branch ref still exists.
        git(root, 'checkout', '-b', 'crusade/demo-slice-a')
        (root / 'a.ts').write_text('export const a = 1;\n', encoding='utf-8')
        git(root, 'add', 'a.ts')
        git(root, 'commit', '-m', 'slice-a work')
        git(root, 'checkout', 'crusade/demo')
        git(root, 'merge', '--no-ff', 'crusade/demo-slice-a', '-m', 'Merge crusade/demo-slice-a')
        merge_a = git(root, 'rev-parse', 'HEAD')

        # slice-b: prefixed branch merged before `prev`, branch ref deleted after merge.
        git(root, 'checkout', '-b', 'crusade/demo-slice-b')
        (root / 'b.ts').write_text('export const b = 2;\n', encoding='utf-8')
        git(root, 'add', 'b.ts')
        git(root, 'commit', '-m', 'slice-b work')
        git(root, 'checkout', 'crusade/demo')
        git(root, 'merge', '--no-ff', 'crusade/demo-slice-b', '-m', 'Merge crusade/demo-slice-b')
        merge_b = git(root, 'rev-parse', 'HEAD')
        git(root, 'branch', '-d', 'crusade/demo-slice-b')

        prev = git(root, 'rev-parse', 'HEAD')

        # slice-c: merged inside `prev..tip`, then branch deleted.
        git(root, 'checkout', '-b', 'crusade/demo-slice-c')
        (root / 'c.ts').write_text('export const c = 3;\n', encoding='utf-8')
        git(root, 'add', 'c.ts')
        git(root, 'commit', '-m', 'slice-c work')
        git(root, 'checkout', 'crusade/demo')
        git(root, 'merge', '--no-ff', 'crusade/demo-slice-c', '-m', 'Merge crusade/demo-slice-c')
        git(root, 'branch', '-d', 'crusade/demo-slice-c')

        tip = git(root, 'rev-parse', 'HEAD')

        # slice-d: active prefixed branch with unmerged commit.
        git(root, 'checkout', '-b', 'crusade/demo-slice-d')
        (root / 'd.ts').write_text('export const d = 4;\n', encoding='utf-8')
        git(root, 'add', 'd.ts')
        git(root, 'commit', '-m', 'slice-d wip')
        git(root, 'checkout', 'crusade/demo')

        plan = root / 'PLAN.md'
        plan.write_text(
            'Estimate: slice-a 2h 10L +\n'
            'Estimate: slice-b 2h 10L +\n'
            'Estimate: slice-c 2h 10L +\n'
            'Estimate: slice-d 2h 10L +\n'
            'Estimate: slice-e 2h 10L +\n',
            encoding='utf-8',
        )
        return dict(run_base=run_base, prev=prev, tip=tip, merge_a=merge_a, merge_b=merge_b, plan=plan)

    def test_merged_and_prefixed_slices_not_reported_as_unstarted(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            ctx = self._build_repo(root)

            # Cycle-window invocation (explicit --run-base, as cycle.py calls pulse.py)
            out = run_pulse(root, ctx['prev'], ctx['tip'], '--map', str(ctx['plan']), '--run-base', ctx['run_base'], '--all')
            self.assertIn('estimate slice-a 2h: merged (prior %s)' % ctx['merge_a'][:8], out)
            self.assertIn('estimate slice-b 2h: merged (prior %s)' % ctx['merge_b'][:8], out)
            self.assertIn('estimate slice-c: 2h planned,', out)
            self.assertIn('estimate slice-d 2h: not merged', out)
            self.assertIn('not started (no branch): slice-e', out)
            for started in ('slice-a', 'slice-b', 'slice-c', 'slice-d'):
                not_started_lines = [l for l in out.splitlines() if l.startswith('not started')]
                self.assertTrue(all(started not in l for l in not_started_lines), out)

            # Standalone invocation without --run-base infers prior merges from merge-base with main.
            standalone = run_pulse(root, ctx['prev'], ctx['tip'], '--map', str(ctx['plan']), '--all')
            self.assertIn('estimate slice-a 2h: merged (prior %s)' % ctx['merge_a'][:8], standalone)
            self.assertIn('estimate slice-b 2h: merged (prior %s)' % ctx['merge_b'][:8], standalone)
            self.assertIn('not started (no branch): slice-e', standalone)

            # Even after main fast-forwards to tip, prior merges are still detected.
            git(root, 'checkout', 'main')
            git(root, 'merge', '--ff-only', 'crusade/demo')
            after_ff = run_pulse(root, ctx['prev'], ctx['tip'], '--map', str(ctx['plan']), '--all')
            self.assertIn('estimate slice-a 2h: merged (prior %s)' % ctx['merge_a'][:8], after_ff)
            self.assertIn('estimate slice-b 2h: merged (prior %s)' % ctx['merge_b'][:8], after_ff)
            self.assertIn('not started (no branch): slice-e', after_ff)


if __name__ == '__main__':
    unittest.main()
