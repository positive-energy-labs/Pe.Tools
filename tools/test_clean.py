import os, stat, subprocess, tempfile, time, unittest
from pathlib import Path

import clean


class CleanTests(unittest.TestCase):
    def test_removes_inside_a_root_and_refuses_outside(self):
        base = Path(tempfile.mkdtemp(prefix='clean-test-'))
        deep = base / 'ts' / 'node_modules' / 'pkg'
        deep.mkdir(parents=True)
        locked = deep / 'pack.idx'
        locked.write_text('x')
        os.chmod(locked, stat.S_IREAD)
        allowed = clean.roots()
        self.assertTrue(clean.clean(str(base), allowed)['removed'])
        self.assertFalse(base.exists())
        self.assertEqual(clean.clean(tempfile.gettempdir(), allowed)['refused'], 'an allowed root itself')
        self.assertEqual(clean.clean(str(clean.CHECKOUT), allowed)['refused'], 'a checkout itself')
        self.assertEqual(clean.clean(str(Path.home() / 'Documents'), allowed)['refused'], 'outside every allowed root')

    def test_worktree_with_unsaved_work_is_refused_until_forced_and_deletes_in_background(self):
        base = Path(tempfile.mkdtemp(prefix='clean-test-')).resolve()
        repo, tree = base / 'repo', base / 'tree'
        me = ['-c', 'user.name=t', '-c', 'user.email=t@t']

        def git(*args, at=repo):
            subprocess.run(['git', '-C', str(at), *args], check=True, capture_output=True)

        repo.mkdir()
        git('init', '-q')
        (repo / 'a.txt').write_text('a')
        git('add', '-A')
        git(*me, 'commit', '-qm', 'a')
        git('worktree', 'add', '-q', str(tree), '-b', 'idea')
        checkout, clean.CHECKOUT = clean.CHECKOUT, repo
        try:
            allowed = clean.roots()
            (tree / 'new.txt').write_text('unsaved')
            self.assertIn('1 uncommitted or untracked files', clean.clean(str(tree), allowed)['refused'])
            self.assertTrue(tree.exists())
            (tree / 'new.txt').unlink()
            result = clean.clean(str(tree), allowed)
            self.assertEqual((result['removed'], result['deleting']), (True, 'background'))
            self.assertNotIn(tree, clean.worktrees())
            deadline = time.monotonic() + 20
            while list(base.glob(clean.TRASH + '*')) and time.monotonic() < deadline:
                time.sleep(0.2)
            self.assertEqual(list(base.glob(clean.TRASH + '*')), [])
            git('worktree', 'add', '-q', '--detach', str(tree), 'idea')
            git(*me, 'commit', '-qm', 'loose', '--allow-empty', at=tree)
            self.assertIn('detached commits', clean.clean(str(tree), allowed)['refused'])
            self.assertTrue(clean.clean(str(tree), allowed, force=True)['removed'])
        finally:
            clean.CHECKOUT = checkout
            time.sleep(1)
            clean.clean(str(base), clean.roots())


if __name__ == '__main__':
    unittest.main()
