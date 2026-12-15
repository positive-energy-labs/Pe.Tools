import io, json, os, stat, subprocess, sys, tempfile, time, unittest
from contextlib import redirect_stdout
from pathlib import Path

import clean

ME = ['-c', 'user.name=t', '-c', 'user.email=t@t']


def git(at, *args):
    subprocess.run(['git', '-C', str(at), *args], check=True, capture_output=True)


def trash_in(folder):
    return [p for p in folder.iterdir() if clean.TRASH.match(p.name)]


def wait_gone(folder, seconds=30):
    deadline = time.monotonic() + seconds
    while trash_in(folder) and time.monotonic() < deadline:
        time.sleep(0.2)
    return not trash_in(folder)


class CleanTests(unittest.TestCase):
    def setUp(self):
        self.base = Path(tempfile.mkdtemp(prefix='clean-test-')).resolve()
        self.addCleanup(lambda: (wait_gone(self.base), clean.purge(self.base)))
        # Never sweep this machine's real dev T3 data from a test.
        dev_t3, clean.DEV_T3 = clean.DEV_T3, self.base / 'dev-t3'
        self.addCleanup(setattr, clean, 'DEV_T3', dev_t3)

    def repo(self):
        """A tiny repo with one worktree, standing in for the checkout the tool belongs to."""
        repo, tree = self.base / 'repo', self.base / 'tree'
        repo.mkdir()
        git(repo, 'init', '-q')
        (repo / 'a.txt').write_text('a')
        git(repo, 'add', '-A')
        git(repo, *ME, 'commit', '-qm', 'a')
        git(repo, 'worktree', 'add', '-q', str(tree), '-b', 'idea')
        return repo, tree

    def as_checkout(self, repo):
        checkout, clean.CHECKOUT = clean.CHECKOUT, repo
        self.addCleanup(setattr, clean, 'CHECKOUT', checkout)
        return clean.roots()

    def test_removes_inside_a_root_and_refuses_outside(self):
        scratch = self.base / 'scratch'
        deep = scratch / 'ts' / 'node_modules' / 'pkg'
        deep.mkdir(parents=True)
        locked = deep / 'pack.idx'
        locked.write_text('x')
        os.chmod(locked, stat.S_IREAD)
        allowed = clean.roots()
        self.assertTrue(clean.clean(str(scratch), allowed)['removed'])
        self.assertFalse(scratch.exists())
        self.assertTrue(wait_gone(self.base), 'the read-only file must not strand the background delete')
        self.assertEqual(clean.clean(tempfile.gettempdir(), allowed)['refused'], 'an allowed root itself')
        self.assertEqual(clean.clean(str(clean.CHECKOUT), allowed)['refused'], 'a checkout itself')
        self.assertEqual(clean.clean(str(Path.home() / 'Documents'), allowed)['refused'], 'outside every allowed root')

    def test_removing_a_worktree_deletes_its_dev_t3_data_and_keeps_live_ones(self):
        repo, tree = self.repo()
        allowed = self.as_checkout(repo)
        mine, live, stray = (clean.DEV_T3 / name for name in ('tree-1', 'repo-2', 'stray-3'))
        for folder, owner in ((mine, tree), (live, repo), (stray, self.base / 'gone')):
            (folder / 'pe-dev' / 'userdata').mkdir(parents=True)
            (folder / 'checkout').write_text(str(owner), encoding='utf-8')
        result = clean.clean(str(tree), allowed)
        self.assertTrue(result['removed'])
        self.assertEqual(sorted(result['devT3']), sorted([str(mine), str(stray)]))
        self.assertFalse(mine.exists())
        self.assertFalse(stray.exists())
        self.assertTrue((live / 'pe-dev' / 'userdata').exists())
        self.assertTrue(wait_gone(self.base))

    def test_unsaved_work_is_refused_until_forced(self):
        repo, tree = self.repo()
        allowed = self.as_checkout(repo)
        (tree / 'new.txt').write_text('unsaved')
        self.assertIn('1 uncommitted or untracked files', clean.clean(str(tree), allowed)['refused'])
        self.assertTrue((tree / 'new.txt').exists())
        self.assertTrue(clean.clean(str(tree), allowed, force=True)['removed'])
        self.assertNotIn(tree, clean.worktrees())

    def test_clean_worktree_goes_in_the_background_and_is_unregistered(self):
        repo, tree = self.repo()
        allowed = self.as_checkout(repo)
        result = clean.clean(str(tree), allowed)
        self.assertEqual((result['removed'], result['deleting']), (True, 'background'))
        self.assertNotIn(tree, clean.worktrees())
        self.assertTrue(wait_gone(self.base))

    def test_a_serial_batch_deletes_in_this_process_one_path_at_a_time(self):
        first, second = self.base / 'one', self.base / 'two'
        for scratch in (first, second):
            (scratch / 'node_modules').mkdir(parents=True)
        batch = self.base / 'batch.txt'
        batch.write_text(f'{first}\n\n{second}\n', encoding='utf-8')
        out = io.StringIO()
        with redirect_stdout(out):
            code = clean.main(['--serial', '--from', str(batch)])
        results = [json.loads(line) for line in out.getvalue().splitlines()]
        self.assertEqual((code, [r['deleting'] for r in results]), (0, ['in place', 'in place']))
        self.assertFalse(first.exists() or second.exists() or trash_in(self.base))

    def test_detached_commits_and_locks_are_refused(self):
        repo, tree = self.repo()
        allowed = self.as_checkout(repo)
        git(tree, 'checkout', '-q', '--detach')
        git(tree, *ME, 'commit', '-qm', 'loose', '--allow-empty')
        self.assertIn('detached commits', clean.clean(str(tree), allowed)['refused'])
        git(tree, 'checkout', '-q', 'idea')
        git(repo, 'worktree', 'lock', str(tree))
        self.assertIn('locked', clean.clean(str(tree), allowed)['refused'])
        self.assertTrue(clean.clean(str(tree), allowed, force=True)['removed'])
        self.assertNotIn(tree, clean.worktrees())

    @unittest.skipUnless(os.name == 'nt', 'an open file blocks deletion only on Windows')
    def test_retry_an_emptied_worktree_after_its_folder_is_released(self):
        repo, tree = self.repo()
        self.as_checkout(repo)
        with subprocess.Popen(
            [sys.executable, '-u', '-c', 'print("ready"); input()'], cwd=tree,
            stdin=subprocess.PIPE, stdout=subprocess.PIPE,
        ) as holder:
            try:
                self.assertEqual(holder.stdout.readline().strip(), b'ready')
                with redirect_stdout(io.StringIO()) as output:
                    self.assertEqual(clean.main([str(tree)]), 2)
                result = json.loads(output.getvalue())
                self.assertEqual((result['removed'], result['emptied'], result['held']), (False, True, True))
                self.assertEqual(list(tree.iterdir()), [])
                self.assertIn(tree, clean.worktrees())
            finally:
                holder.communicate(b'\n', timeout=10)
        self.assertTrue(clean.clean(str(tree), clean.roots())['removed'])
        self.assertNotIn(tree, clean.worktrees())

    @unittest.skipUnless(os.name == 'nt', 'an open file blocks deletion only on Windows')
    def test_a_failed_forced_delete_keeps_the_lock(self):
        repo, tree = self.repo()
        git(repo, 'worktree', 'lock', str(tree))
        allowed = self.as_checkout(repo)
        with open(tree / 'a.txt'):  # held open: neither the rename nor the in-place delete can finish
            with self.assertRaises(OSError):
                clean.clean(str(tree), allowed, force=True)
        self.assertTrue((repo / '.git' / 'worktrees' / tree.name / 'locked').exists(), 'plain git must still refuse it')
        self.assertIn('git cannot read', clean.clean(str(tree), allowed)['refused'])  # half gone, so --force
        self.assertTrue(clean.clean(str(tree), allowed, force=True)['removed'])
        self.assertNotIn(tree, clean.worktrees())

    def test_another_repos_worktree_and_a_parent_folder_are_checked_too(self):
        repo, tree = self.repo()
        (tree / 'new.txt').write_text('unsaved')
        allowed = clean.roots()  # the tool's own checkout: this worktree belongs to a different repo
        self.assertIn('uncommitted or untracked', clean.clean(str(tree), allowed)['refused'])
        allowed = self.as_checkout(repo)
        self.assertIn(str(tree), clean.clean(str(self.base), allowed)['refused'])
        self.assertTrue(tree.exists())

    def test_purge_and_sweep_touch_only_trees_this_tool_renamed(self):
        allowed = clean.roots()
        keep = self.base / '.Trash-1000'
        keep.mkdir()
        self.assertEqual(clean.main(['--purge', str(keep)]), 1)
        self.assertEqual(clean.main(['--purge', str(Path.home() / 'Documents')]), 1)
        stale = self.base / '.trash-old-0123abcd'
        stale.mkdir()
        scratch = self.base / 'scratch'
        scratch.mkdir()
        self.assertEqual(clean.main([str(scratch)]), 0)
        self.assertTrue(wait_gone(self.base), 'the stale renamed tree is finished off')
        self.assertTrue(keep.exists())
        self.assertIsNotNone(clean.purge_refusal(Path.home() / '.trash-x-0123abcd', allowed))


@unittest.skipUnless(os.name == 'nt', 'NTFS junctions exist only on Windows')
class JunctionTests(unittest.TestCase):
    """Deleting a worktree must never empty what its node_modules junctions point to (pnpm's shared store).
    Git for Windows before 2.54.0 did (2026-12-03: 130 packages); doctor's Git floor rests on this test."""

    def setUp(self):
        self.base = Path(tempfile.mkdtemp(prefix='junction-test-')).resolve()
        self.addCleanup(lambda: (wait_gone(self.base), clean.purge(self.base)))
        self.canary = self.base / 'store' / 'pkg'
        self.canary.mkdir(parents=True)
        (self.canary / 'index.js').write_text('canary')
        self.repo = self.base / 'repo'
        self.repo.mkdir()
        git(self.repo, 'init', '-q')
        (self.repo / '.gitignore').write_text('node_modules/\n')
        git(self.repo, 'add', '-A')
        git(self.repo, *ME, 'commit', '-qm', 'a')

    def worktree(self, name):
        tree = self.base / name
        git(self.repo, 'worktree', 'add', '-q', str(tree), '-b', name)
        link = tree / 'node_modules' / 'pkg'
        link.parent.mkdir()
        subprocess.run(['cmd', '/c', 'mklink', '/J', str(link), str(self.canary)], check=True, capture_output=True)
        self.assertTrue(os.path.isjunction(link))
        self.addCleanup(lambda: os.path.isjunction(link) and os.rmdir(link))  # unlink, never descend
        return tree

    def assert_canary_intact(self):
        self.assertEqual((self.canary / 'index.js').read_text(), 'canary', 'the junction target was emptied')

    def test_git_worktree_remove_leaves_the_junction_target(self):
        for flags in ([], ['--force']):
            with self.subTest(flags=flags):
                tree = self.worktree('plain' if not flags else 'forced')
                # Git 2.56.1 exits 0 and leaves the folder behind; what must hold is that it ran and spared the target.
                subprocess.run(['git', '-C', str(self.repo), 'worktree', 'remove', *flags, str(tree)], capture_output=True)
                listed = subprocess.run(['git', '-C', str(self.repo), 'worktree', 'list', '--porcelain'],
                                        capture_output=True, text=True, check=True).stdout
                self.assertNotIn(tree.name, listed, 'git refused the remove, so this proves nothing')
                self.assert_canary_intact()

    def test_clean_leaves_the_junction_target(self):
        checkout, clean.CHECKOUT = clean.CHECKOUT, self.repo
        self.addCleanup(setattr, clean, 'CHECKOUT', checkout)
        for serial in (True, False):  # in place, then the detached background delete
            with self.subTest(serial=serial):
                tree = self.worktree(f'cleaned-{serial}')
                self.assertTrue(clean.clean(str(tree), clean.roots(), serial=serial)['removed'])
                self.assertTrue(wait_gone(self.base))
                self.assert_canary_intact()


if __name__ == '__main__':
    unittest.main()
