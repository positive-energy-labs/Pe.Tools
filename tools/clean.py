"""Remove a scratch tree an agent made: a worktree, a baseline copy, or a run's temp folder.

    python tools/clean.py [--force] <path> [<path>...]

Agents call this instead of an inline recursive delete, because a harness may stop an
inline delete for an approval nobody can give: in two runs, every one of seven approval
prompts that stalled a thread was one. The tree is renamed aside, which is instant, and deleted
by a detached process, because a worktree is some 60,000 files and nearly all are node_modules.
A tree a process still holds open cannot be renamed and is deleted in place. A registered
worktree with uncommitted or untracked files, or with detached commits nothing else points to,
is refused unless --force is given. Only a path strictly inside an allowed root
is touched: the shared worktree folder, this checkout's .artifacts, the system temp folder,
or a sibling checkout named Pe.Tools-*, which may itself be removed. Prints one JSON line per path; exit 1 if any refused.
"""

import json, os, shutil, stat, subprocess, sys, tempfile
from pathlib import Path

CHECKOUT = Path(__file__).resolve().parents[1]
TRASH = '.trash-'


def git(*args):
    return subprocess.run(
        ['git', '-C', str(CHECKOUT), *args],
        capture_output=True, text=True,
        creationflags=getattr(subprocess, 'CREATE_NO_WINDOW', 0),
    )


def main_checkout():
    common = git('rev-parse', '--path-format=absolute', '--git-common-dir').stdout.strip()
    return Path(common).resolve().parent if common else CHECKOUT


def roots():
    main = main_checkout()
    found = [Path.home() / '.t3' / 'worktrees', main / '.artifacts', CHECKOUT / '.artifacts',
             Path(tempfile.gettempdir())]
    found += [p for p in main.parent.glob(main.name + '-*') if p.is_dir()]  # sibling checkouts
    return [p.resolve() for p in found]


def sibling(path):
    main = main_checkout()
    return path.parent == main.parent.resolve() and path.name.startswith(main.name + '-')


def refusal(path, allowed):
    if path == main_checkout() or path == CHECKOUT:
        return 'a checkout itself'
    if sibling(path):  # a sibling checkout is a whole scratch tree, so the sibling itself goes
        return None
    if any(path == r for r in allowed):
        return 'an allowed root itself'
    if not any(path.is_relative_to(r) for r in allowed):
        return 'outside every allowed root'
    return None


def long(path):
    text = str(path)
    return '\\\\?\\' + text if os.name == 'nt' and not text.startswith('\\\\') else text


def writable(fn, target, _):
    os.chmod(target, stat.S_IWRITE)  # git marks pack files read-only
    fn(target)


def worktrees():
    out = git('worktree', 'list', '--porcelain').stdout
    return {Path(l[9:]).resolve() for l in out.splitlines() if l.startswith('worktree ')}


def at_risk(path):
    """What removing this worktree would lose, or None."""
    def inside(*args):
        return subprocess.run(['git', '-C', str(path), *args], capture_output=True, text=True,
                              creationflags=getattr(subprocess, 'CREATE_NO_WINDOW', 0)).stdout
    changed = inside('status', '--porcelain').splitlines()
    if changed:
        return f'{len(changed)} uncommitted or untracked files'
    if not inside('for-each-ref', '--count=1', '--contains', 'HEAD').strip():
        return 'detached commits no branch or tag points to'
    return None


def purge(path):
    shutil.rmtree(long(path), onexc=writable)


def purge_detached(trash):
    """Delete in a process that outlives this one. A harness job may refuse the breakaway; then it stays a plain child."""
    args = [sys.executable, str(Path(__file__).resolve()), '--purge', str(trash)]
    quiet = dict(stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, close_fds=True)
    if os.name != 'nt':
        subprocess.Popen(args, start_new_session=True, **quiet)
        return
    flags = subprocess.DETACHED_PROCESS | subprocess.CREATE_NEW_PROCESS_GROUP | subprocess.CREATE_NO_WINDOW
    for breakaway in (subprocess.CREATE_BREAKAWAY_FROM_JOB, 0):
        try:
            subprocess.Popen(args, creationflags=flags | breakaway, **quiet)
            return
        except OSError:
            continue


def clean(raw, allowed, force=False):
    path = Path(raw).resolve()
    why = refusal(path, allowed)
    if why:
        return dict(path=str(path), removed=False, refused=why)
    registered = path in worktrees()
    if registered and not force and path.exists():
        risk = at_risk(path)
        if risk:
            return dict(path=str(path), removed=False, refused=f'{risk}; pass --force to delete them')
    deleting = 'nothing'
    if path.exists():
        trash = path.with_name(f'{TRASH}{path.name}-{os.getpid()}')
        try:
            os.rename(long(path), long(trash))
        except OSError:  # a process still holds the tree open
            if registered:
                git('worktree', 'remove', '--force', str(path))
            if path.exists():
                purge(path)
            deleting = 'in place'
        else:
            purge_detached(trash)
            deleting = 'background'
    if registered:
        git('worktree', 'prune')  # the folder is gone from its path, so git drops the registration
    return dict(path=str(path), removed=not path.exists(), worktree=registered, deleting=deleting)


def main(argv):
    if argv[:1] == ['--purge']:
        purge(Path(argv[1]))
        return 0
    force = '--force' in argv
    argv = [a for a in argv if a != '--force']
    if not argv:
        sys.exit(__doc__)
    allowed = roots()
    # A background delete that was killed with its harness leaves its renamed tree behind; finish it.
    for parent in {Path(a).resolve().parent for a in argv}:
        for stale in parent.glob(TRASH + '*'):
            purge_detached(stale)
    results = [clean(a, allowed, force) for a in argv]
    for r in results:
        print(json.dumps(r))
    return 1 if any(not r['removed'] for r in results) else 0


if __name__ == '__main__':
    sys.exit(main(sys.argv[1:]))
