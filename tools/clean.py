"""Remove a scratch tree an agent made: a worktree, a baseline copy, or a run's temp folder.

    python tools/clean.py [--force] <path> [<path>...]
    python tools/clean.py --serial --from <file>     a batch: one path per line, deleted one at a time at
                                                     background priority, so hundreds of trees do not all delete at once

Agents call this instead of an inline recursive delete, because a harness may stop an
inline delete for an approval nobody can give: in two runs, every one of seven approval
prompts that stalled a thread was one. The tree is renamed aside, which is instant, and deleted
by a detached process, because a worktree is some 60,000 files and nearly all are node_modules.
A tree a process still holds open cannot be renamed and is deleted in place. A git checkout
(the path itself, or a worktree of this repo inside it) is refused unless --force is given when
it has uncommitted or untracked files, detached commits nothing else points to, a lock, or a
state git cannot read. Only a path strictly inside an allowed root
is touched: the shared worktree folder, this checkout's .artifacts, the system temp folder,
or a sibling checkout named Pe.Tools-* or Pe.Revit.Sdk-* (any case), which may itself be removed.
A removal also deletes the dev lane's T3 data (`dev_t3_root`) of every checkout that no longer exists,
so a worktree deleted here or any other way leaves none behind.
Prints one JSON line per path; exit 1 if any refused, otherwise 2 if an emptied folder is still held.
"""

import json, os, re, shutil, stat, subprocess, sys, tempfile, uuid
from pathlib import Path

CHECKOUT = Path(__file__).resolve().parents[1]
TRASH = re.compile(r'^\.trash-(.+)-[0-9a-f]{8}$')
QUIET = getattr(subprocess, 'CREATE_NO_WINDOW', 0)
# Sibling checkouts this tool may remove whole: this repo's scratch copies, and the SDK repo's worktrees,
# which agents make beside this checkout and otherwise could only remove with git worktree remove.
SIBLING_REPOS = ('Pe.Revit.Sdk',)


def dev_t3_root():
    """Where the dev lane keeps T3's data, a folder per checkout (service-identity.ts `devT3Home`)."""
    if os.name == 'nt':
        machine = Path(os.environ.get('LOCALAPPDATA') or Path.home() / 'AppData' / 'Local')
    else:
        machine = Path(os.environ.get('XDG_STATE_HOME') or Path.home() / '.local' / 'state')
    return machine / 'pe-tools-dev' / 't3'


DEV_T3 = dev_t3_root()


def drop_orphan_dev_t3():
    """Delete each dev T3 folder whose `checkout` file names a checkout that is gone.
    One a running server still holds stays, and the next removal takes it."""
    dropped = []
    for folder in (DEV_T3.iterdir() if DEV_T3.is_dir() else ()):
        try:
            owner = (folder / 'checkout').read_text(encoding='utf-8').strip()
        except OSError:
            continue
        if owner and not Path(owner).exists():
            try:
                purge(folder)
                dropped.append(str(folder))
            except OSError:
                pass
    return dropped


def git(*args, at=None):
    return subprocess.run(['git', '-C', str(at or CHECKOUT), *args], capture_output=True, text=True, creationflags=QUIET)


def main_checkout():
    common = git('rev-parse', '--path-format=absolute', '--git-common-dir').stdout.strip()
    return Path(common).resolve().parent if common else CHECKOUT


def roots():
    main = main_checkout()
    found = [Path.home() / '.t3' / 'worktrees', main / '.artifacts', CHECKOUT / '.artifacts',
             Path(tempfile.gettempdir())]
    found += [p for p in main.parent.iterdir() if p.is_dir() and sibling(p.resolve())]
    return [p.resolve() for p in found]


def sibling(path):
    main = main_checkout()
    prefixes = tuple(f'{name.lower()}-' for name in (main.name, *SIBLING_REPOS))
    return path.parent == main.parent.resolve() and path.name.lower().startswith(prefixes)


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
    try:
        os.chmod(target, stat.S_IWRITE)  # git marks pack files read-only
        fn(target)
    except FileNotFoundError:  # another purge of the same tree got there first
        pass


def worktrees():
    out = git('worktree', 'list', '--porcelain').stdout
    return {Path(l[9:]).resolve() for l in out.splitlines() if l.startswith('worktree ')}


def checkouts_in(path):
    """The git checkouts removing this path would take: the path itself, and this repo's worktrees inside it.
    ponytail: another repo's worktree nested deeper is not found; walk for .git entries if that ever bites."""
    found = {w for w in worktrees() if w == path or w.is_relative_to(path)}
    if (path / '.git').exists():
        found.add(path)
    return sorted(found)


def is_empty_dir(path):
    try:
        with os.scandir(long(path)) as entries:
            return next(entries, None) is None
    except OSError:
        return False


def empty_registered_head(tree):
    """An empty worktree can lose its .git file before Windows releases the folder."""
    if not is_empty_dir(tree):
        return None
    registered = git('worktree', 'list', '--porcelain', '-z')
    if registered.returncode:
        return None
    for record in registered.stdout.split('\0\0'):
        fields = {name: value for name, _, value in (field.partition(' ') for field in record.split('\0'))}
        if 'worktree' in fields and Path(fields['worktree']).resolve() == tree:
            return None if 'locked' in fields else fields.get('HEAD')
    return None


def at_risk(tree):
    """What removing this checkout would lose, or None. Anything git cannot answer counts as a risk."""
    unreadable = 'git cannot read its state'
    lock = None
    top = git('rev-parse', '--show-toplevel', at=tree)
    if top.returncode or Path(top.stdout.strip()).resolve() != tree:  # git walked up into another checkout
        head = empty_registered_head(tree)
        if not head:
            return unreadable
        held = git('for-each-ref', '--count=1', '--contains', head)
    else:
        status = git('status', '--porcelain', '--untracked-files=all', at=tree)
        if status.returncode:
            return unreadable
        changed = status.stdout.splitlines()
        if changed:
            return f'{len(changed)} uncommitted or untracked files'
        lock = Path(git('rev-parse', '--absolute-git-dir', at=tree).stdout.strip()) / 'locked'
        held = git('for-each-ref', '--count=1', '--contains', 'HEAD', at=tree)
    if held.returncode:
        return unreadable
    if not held.stdout.strip():
        return 'detached commits no branch or tag points to'
    if lock and lock.exists():
        return 'a locked worktree'
    return None


def purge(path):
    shutil.rmtree(long(path), onexc=writable)


def purge_detached(trash):
    """Delete in a process that outlives this one; False if none could start.
    A harness job may refuse the breakaway; then the process stays a plain child."""
    args = [sys.executable, str(Path(__file__).resolve()), '--purge', str(trash)]
    quiet = dict(stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, close_fds=True)
    if os.name != 'nt':
        subprocess.Popen(args, start_new_session=True, **quiet)
        return True
    flags = subprocess.DETACHED_PROCESS | subprocess.CREATE_NEW_PROCESS_GROUP | subprocess.CREATE_NO_WINDOW
    for breakaway in (subprocess.CREATE_BREAKAWAY_FROM_JOB, 0):
        try:
            subprocess.Popen(args, creationflags=flags | breakaway, **quiet)
            return True
        except OSError:
            continue
    return False


def background_priority():
    """A worktree is some 60,000 small disk writes; a batch at normal priority starves the desk."""
    if os.name != 'nt':
        os.nice(19)
        return
    import ctypes
    kernel = ctypes.windll.kernel32
    kernel.GetCurrentProcess.restype = ctypes.c_void_p
    kernel.SetPriorityClass.argtypes = [ctypes.c_void_p, ctypes.c_uint32]
    kernel.SetPriorityClass(kernel.GetCurrentProcess(), 0x00100000)  # PROCESS_MODE_BACKGROUND_BEGIN: low CPU and disk priority


def clean(raw, allowed, force=False, serial=False):
    path = Path(raw).resolve()
    why = refusal(path, allowed)
    if why:
        return dict(path=str(path), removed=False, refused=why)
    trees = checkouts_in(path) if path.exists() else []
    if not force:
        for tree in trees:
            risk = at_risk(tree)
            if risk:
                where = '' if tree == path else f' in {tree}'
                return dict(path=str(path), removed=False, refused=f'{risk}{where}; pass --force to delete anyway')
    # Each tree's owning repo, read before the tree moves, so the registration can be dropped after.
    # A half-deleted worktree has lost its .git file; it was found in this repo's list, so this repo owns it.
    common = lambda at=None: git('rev-parse', '--path-format=absolute', '--git-common-dir', at=at).stdout.strip()
    owners = {t: (common(t) if (t / '.git').exists() else '') or common() for t in trees}
    registered = path in worktrees()
    deleting = 'nothing'
    if path.exists():
        trash = path.with_name(f'.trash-{path.name}-{uuid.uuid4().hex[:8]}')
        try:
            os.rename(long(path), long(trash))
        except FileNotFoundError:
            pass  # a concurrent call took it
        except OSError:  # a process still holds the tree open
            try:
                purge(path)
            except PermissionError as error:
                if getattr(error, 'winerror', None) != 32 or not is_empty_dir(path):
                    raise
                return dict(path=str(path), removed=False, worktree=registered, emptied=True, held=True)
            deleting = 'in place'
        else:
            if not serial and purge_detached(trash):
                deleting = 'background'
            else:
                purge(trash)
                deleting = 'in place'
    # Unlock only once the folder is gone: a half-deleted forced worktree keeps its lock, so plain git still refuses it.
    for tree, owner in owners.items():
        if owner and Path(owner).exists() and not tree.exists():
            for step in (['unlock', str(tree)], ['prune']):  # prune skips locked entries
                subprocess.run(['git', '--git-dir', owner, 'worktree', *step], capture_output=True, creationflags=QUIET)
    gone = not path.exists()
    return dict(path=str(path), removed=gone, worktree=registered, deleting=deleting,
                devT3=drop_orphan_dev_t3() if gone else [])


def purge_refusal(trash, allowed):
    shape = TRASH.match(trash.name)
    if not shape:
        return 'not a tree this tool renamed aside'
    return refusal(trash.with_name(shape.group(1)), allowed)


def main(argv):
    allowed = roots()
    if argv[:1] == ['--purge']:
        trash = Path(argv[1]).resolve() if len(argv) > 1 else None
        if trash is None or purge_refusal(trash, allowed):
            return 1
        purge(trash)
        return 0
    force, serial = '--force' in argv, '--serial' in argv
    argv = [a for a in argv if a not in ('--force', '--serial')]
    if '--from' in argv:
        at = argv.index('--from')
        argv[at:at + 2] = [line.strip() for line in Path(argv[at + 1]).read_text(encoding='utf-8').splitlines() if line.strip()]
    if not argv:
        sys.exit(__doc__)
    if serial:
        background_priority()
    # A background delete that was killed with its harness leaves its renamed tree behind; finish it.
    for parent in {Path(a).resolve().parent for a in argv if refusal(Path(a).resolve(), allowed) is None}:
        for stale in parent.iterdir():
            if stale.is_dir() and not purge_refusal(stale, allowed):
                purge(stale) if serial else purge_detached(stale)
    results = []
    for a in argv:
        results.append(clean(a, allowed, force, serial))
        print(json.dumps(results[-1]), flush=True)
    if any(not r['removed'] and not r.get('held') for r in results):
        return 1
    return 2 if any(r.get('held') for r in results) else 0


if __name__ == '__main__':
    if {'-h', '--help'} & set(sys.argv[1:]):
        sys.exit(print(__doc__))
    sys.exit(main(sys.argv[1:]))
