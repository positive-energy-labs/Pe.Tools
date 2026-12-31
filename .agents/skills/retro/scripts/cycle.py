"""Write the run's cycle report from git, T3 and the run directory. The root reads it and nothing else."""
import argparse
import collections
import contextlib
import datetime as dt
import json
import os
from pathlib import Path
import re
import sqlite3
import subprocess
import sys

from retro import ts

DB = Path(os.environ.get('PE_T3_STATE_DB', Path.home() / '.t3/userdata/statev2.sqlite')).expanduser()
ROLES = re.compile(r'\b(implementor|driver|integrator)\b', re.I)
STATES = ('open', 'fixing', 'fixed', 'owed?', 'owed')
STAMPS = ('PROVEN', 'FALSIFIED', 'UNPROVEN')
CEILING = re.compile(r'^(?:\W*Ceiling:[ \t]*([+-]?\d+)L\b|ceiling_net_prod_loc:[ \t]*([+-]?\d+)[ \t]*$)', re.M)
NON_VOIDING_PATH = re.compile(
    r'\.(?:md|mdx|txt)$|(?:^|/)docs/|\.(?:test|spec|guard|journey|gen|generated)\.|'
    r'(?:^|/)(?:tests?|__tests__|fixtures?|generated)/|Tests?/|'
    r'(?:^|/)(?:test_[^/]+\.py|[^/]+_test\.py)$'
)
LOCAL_REPO = 'Pe.Tools'
STAMP_COMMIT = re.compile(r'(?:(?P<repo>[\w.-]+)\s+)?(?P<sha>[0-9a-f]{7,64})(?:\s+\(merged at [0-9a-f]{7,64}\))?')
REPO = re.compile(r'^Repo:[ \t]+([\w.-]+)[ \t]+(.+)[ \t]+(\S+)[ \t]*$', re.M)
JOURNEY_HEADER = '| Row | Status | SHA | Lane | Route folders | Observed |'

INIT_TEMPLATES = {
    'MAP.md': '\n'.join([
        '# Run Map',
        '',
        '## Done when',
        '',
        '<!-- Replace with one line per outcome, e.g. - view: Pea exports an open Revit view by document ID alone. -->',
        '',
        '## Slices',
        '',
        'Wave: 1 (list slice branches here)',
        'Wave-Status: 1 ACTIVE',
        '# Ceiling: +0L',
        '<!-- Estimate: <branch> <hours>h [<lines>L [+|-|0]] -->',
        '',
        '## Journeys',
        '',
    ]),
    'BACKLOG.md': '\n'.join([
        '# Backlog',
        '',
        'Format: `- [open|fixing|fixed|owed?|owed] <id> <role> <sha> <loc>: <evidence>`',
        '',
    ]),
    'ROWS.md': '\n'.join([
        '# Rows',
        '',
        'Update each seeded journey in place. Keep its ID. Record the observed effect and evidence.',
        'For carry-forward list tracked feature inputs and proofInputs. Use sources for generated cards.',
        'Stamps: `PROVEN`, `FALSIFIED`, `UNPROVEN`.',
        '',
        'One repo per row. Bare SHA means Pe.Tools. For another repo, add a line like',
        '`Repo: SDK /absolute/path/to/checkout <candidate-ref>` above the tables and stamp',
        '`SDK <sha>` in the SHA column. Route folders are relative to that checkout.',
        '',
        '## Test rows',
        '',
        '| Row | Status | SHA | Lane | Observed |',
        '|---|---|---|---|---|',
        '',
        '## Journey rows',
        '',
        JOURNEY_HEADER,
        '|---|---|---|---|---|---|',
        '',
    ]),
    'OWNER-QUEUE.md': '\n'.join([
        '# Owner Queue',
        '',
        '## Decisions',
        '',
        '| Decision | Default taken | Cost of waiting | Time to answer |',
        '|---|---|---|---|',
        '',
        '## Ready to land',
        '',
    ]),
}


def outcomes(text):
    sections = re.split(r'^## Done when[ \t]*$', text, flags=re.M)
    if len(sections) != 2:
        raise ValueError('expected one ## Done when section in MAP.md')
    block = re.split(r'^#{1,2}\s', sections[1], maxsplit=1, flags=re.M)[0]
    required = {}
    for line in block.splitlines():
        if not line.strip():
            continue
        item = re.fullmatch(r'- ([a-zA-Z][\w.-]*):\s+(.+)', line.rstrip())
        if not item:
            raise ValueError('use one "- id: observable outcome" per line under ## Done when')
        if item[1] in required:
            raise ValueError('duplicate outcome ID ' + item[1])
        required[item[1]] = item[2]
    if not required:
        raise ValueError('empty ## Done when in MAP.md')
    return required


def init_run_dir(run_dir, base=None, force=False, map_path=None):
    """Seed a self-documenting run directory without clobbering existing files unless `force`."""
    base_sha = git('rev-parse', '--verify', (base or 'HEAD') + '^{commit}')
    local = run_dir / 'MAP.md'
    lock = run_dir / 'done.json'
    if force and lock.exists():
        raise ValueError('cannot overwrite an approved run, use a new run directory')
    files = {'base.sha': base_sha + '\n', **INIT_TEMPLATES}
    existing = local.read_text(encoding='utf-8') if local.exists() else None
    if map_path or lock.exists() or (existing and existing != files['MAP.md'] and '## Done when' in existing):
        source = (map_path or local).read_text(encoding='utf-8')
        required = outcomes(source)
        if existing not in (None, files['MAP.md'], source):
            raise ValueError('run MAP.md differs from --map')
        files['MAP.md'] = source
        if lock.exists():
            if required != json.loads(lock.read_text(encoding='utf-8')):
                raise ValueError('approved outcomes changed')
        else:
            rows = run_dir / 'ROWS.md'
            if rows.exists() and rows.read_text(encoding='utf-8') != files['ROWS.md']:
                raise ValueError('seed approved outcomes before recording proof in ROWS.md')
            files['ROWS.md'] += ''.join(f'| {key} | UNPROVEN | | | | |\n' for key in required)
            files[lock.name] = json.dumps(required, indent=2, ensure_ascii=False) + '\n'
    run_dir.mkdir(parents=True, exist_ok=True)
    (run_dir / 'last-read').mkdir(parents=True, exist_ok=True)
    created, skipped = [], []
    for name, content in files.items():
        target = run_dir / name
        seed = lock.name in files and (name == 'ROWS.md' or (name == 'MAP.md' and content != existing))
        if target.exists() and not force and not seed:
            skipped.append(name)
            continue
        target.write_text(content, encoding='utf-8', newline='\n')
        created.append(name)
    parts = ['initialized %s (base %s)' % (run_dir, base_sha[:8])]
    if created:
        parts.append('wrote: ' + ', '.join(created))
    if skipped:
        parts.append('kept: ' + ', '.join(skipped))
    if not lock.exists():
        parts.append('draft only, rerun --init with --map <approved-map> to seed outcomes')
    print('; '.join(parts))
    return 0


def check_driver_branch(branch, base=None):
    """Fail if `<branch>` touches any production file relative to its merge-base with `<base>`."""
    import pulse as pulse_module
    branch_sha = git('rev-parse', '--verify', branch + '^{commit}')
    base_ref = base or resolve_main_ref() or 'HEAD'
    git('rev-parse', '--verify', base_ref + '^{commit}')
    merge_base = git('merge-base', base_ref, branch_sha)
    changed = [p for p in git('diff', '--name-only', merge_base + '..' + branch_sha).splitlines() if p]
    offending = [p for p in changed if pulse_module.is_prod(p) or p.endswith('/SKILL.md')]
    if not offending:
        print('OK: %s touches 0 production files (%d non-production changed since %s)' % (
            branch, len(changed), merge_base[:8]))
        return 0
    print('FAIL: %s touches %d production file%s since %s:' % (
        branch, len(offending), '' if len(offending) == 1 else 's', merge_base[:8]))
    for path in offending:
        print('  ' + path)
    return 1


def parse_ceiling(text):
    """Map net-production ceiling (`Ceiling: +2600L`, `Ceiling: 0L`, `Ceiling: -2000L`), or None."""
    match = CEILING.search(text or '')
    return int(match[1] or match[2]) if match else None


def base_map_text(base_sha, map_path):
    """Read the map as it stood at base.sha so a mid-run ceiling edit cannot hide."""
    if not base_sha or not map_path or base_sha.startswith('unknown:'):
        return ''
    try:
        top = Path(git('rev-parse', '--show-toplevel')).resolve()
        rel = map_path.resolve().relative_to(top).as_posix()
        return git('show', '%s:%s' % (base_sha, rel))
    except (OSError, ValueError, subprocess.SubprocessError):
        return ''


def format_run_so_far(pa, pd, ta, td, hours, base_sha, ceiling=None, base_ceiling=None):
    net = pa - pd
    line = 'production +%d -%d, moved %d (net %+d) | tests +%d -%d (net %+d) in %.1f h since %s' % (
        pa, pd, pa + pd, net, ta, td, ta - td, hours, base_sha[:8])
    effective = base_ceiling if base_ceiling is not None else ceiling
    if effective is not None:
        fmt_c = '%+dL' % effective if effective else '0L'
        status = 'OVER CEILING by %+dL' % (net - effective) if net > effective else 'within by %dL' % (effective - net)
        line += '; ceiling %s (%s)' % (fmt_c, status)
        if base_ceiling is not None and ceiling is not None and ceiling != base_ceiling:
            fmt_now = '%+dL' % ceiling if ceiling else '0L'
            line += ' [MAP CEILING CHANGED %s -> %s]' % (fmt_c, fmt_now)
    return line


def own_start(base, tip, main_ref='origin/main'):
    """Where the run's own unlanded work starts: its merge-base with main, once main has moved past the base."""
    fork = git('merge-base', main_ref, tip)
    return fork if fork != tip and git('merge-base', base, fork) == base else base


def resolve_main_ref():
    """Return `origin/main` when present, else `main`, else None."""
    for ref in ('origin/main', 'main'):
        try:
            git('rev-parse', '--verify', ref + '^{commit}')
            return ref
        except ValueError:
            continue
    return None


def run_so_far_text(whole, tip, map_path=None, map_text=''):
    """Deterministic run delta vs frozen `base.sha`, plus unlanded delta vs main when main has moved past base."""
    import pulse as pulse_module
    pa, pd, ta, td = pulse_module.code_lines(whole, tip)
    hours = (pulse_module.when(tip) - pulse_module.when(whole)).total_seconds() / 3600
    line = format_run_so_far(pa, pd, ta, td, hours, whole,
                             ceiling=parse_ceiling(map_text),
                             base_ceiling=parse_ceiling(base_map_text(whole, map_path)))
    main_ref = resolve_main_ref()
    if not main_ref:
        return line
    try:
        fork = own_start(whole, tip, main_ref)
    except ValueError:
        return line
    if fork == whole:
        return line
    ua, ud, uta, utd = pulse_module.code_lines(fork, tip)
    return line + '\nvs %s (unlanded since %s): production +%d -%d, moved %d (net %+d) | tests +%d -%d (net %+d)' % (
        main_ref, fork[:8], ua, ud, ua + ud, ua - ud, uta, utd, uta - utd)


def git(*args):
    p = subprocess.run(['git', *args], capture_output=True, text=True,
                       encoding='utf-8', errors='replace', timeout=60)
    if p.returncode:
        raise ValueError(p.stderr.strip() or 'git returned %s' % p.returncode)
    return p.stdout.strip()


def unknown(error):
    return 'unknown: ' + ' '.join(str(error).split())


def optional(fn):
    try:
        return fn()
    except (OSError, ValueError, sqlite3.Error, subprocess.SubprocessError) as e:
        return unknown(e)


def cycle_files(directory):
    return sorted((p for p in directory.glob('*.md') if p.stem.isdecimal()),
                  key=lambda p: int(p.stem))


def next_n(directory):
    files = cycle_files(directory)
    return int(files[-1].stem) + 1 if files else 1


def read_tip(path):
    match = re.search(r'^Tip: `([0-9a-f]{40,64})`', path.read_text(encoding='utf-8'), re.M)
    if not match:
        raise ValueError('%s has no recorded tip' % path)
    return match[1]


def three_counts(estimates, refs, branches, partners):
    """Inputs are observations, never infer idle or merged from missing data."""
    return (
        sorted(set(estimates) - set(refs)),
        [b['name'] + (' (thread unknown)' if b['running'] is None else '')
         for b in branches if b['has_commits'] and not b['merged'] and b['running'] is not True],
        [p['role'] for p in partners if p['running'] is False
         and isinstance(p['behind'], int) and p['behind'] > 0],
    )


def backlog_counts(text):
    """`- [state] ...` lines, as `delegate` defines a backlog line."""
    found = collections.Counter(m.lower() for m in re.findall(r'^\s*-\s*\[([a-z?]+)\]', text, re.M | re.I))
    return {s: found[s] for s in STATES}


def row_counts(text):
    """One stamp per table row: the first stamp word on a line that starts with `|`."""
    found = collections.Counter()
    for line in text.splitlines():
        m = line.lstrip().startswith('|') and re.search(r'\b(%s)\b' % '|'.join(STAMPS), line)
        if m: found[m[1]] += 1
    return {s: found[s] for s in STAMPS}


def row_sections(text):
    """Collect test and journey tables from ROWS.md."""
    sections, kind = collections.defaultdict(list), None
    for line in text.splitlines():
        heading = re.match(r'#+\s*(test|journey) rows\b', line, re.I)
        if heading:
            kind = heading[1].lower()
        elif line.startswith('#'):
            kind = None
        elif kind and line.lstrip().startswith('|'):
            sections[kind].append(line)
    return sections


def row_kinds(text):
    return {k: row_counts('\n'.join(v)) for k, v in row_sections(text).items()}


def expand_braces(path):
    """Expand `{a,b}` path segments in a route-folder specification."""
    match = re.search(r'\{([^{}]+)\}', path)
    if not match:
        return [path]
    prefix, suffix = path[:match.start()], path[match.end():]
    out = []
    for part in match[1].split(','):
        out.extend(expand_braces(prefix + part.strip() + suffix))
    return out


def parse_route_folders(cell):
    """Extract repo-relative route folders/files from a `ROWS.md` route-folders cell."""
    if not cell or not cell.strip():
        return []
    folders = []
    for chunk in cell.split('`'):
        for tok in re.split(r'[,;](?![^{]*\})', chunk):
            tok = tok.strip().strip('`"\'').removeprefix('./')
            if not tok or ('/' not in tok and '.' not in tok) or re.search(r'\s', tok):
                continue
            for expanded in expand_braces(tok):
                clean = expanded.strip().removeprefix('./')
                if clean and clean not in folders:
                    folders.append(clean)
    return folders


def path_in_folders(path, folders):
    """Ignore incidental docs and tests only inside broader feature folders."""
    for folder in folders:
        root = folder.rstrip('/')
        if path == root:
            return True
        if path.startswith(root + '/') and (
                path.endswith('/SKILL.md') or '.proof.' in path or
                NON_VOIDING_PATH.search(root + '/') or not NON_VOIDING_PATH.search(path)):
            return True
    return False


def _split_table_row(line):
    stripped = line.strip()
    if stripped.startswith('|'):
        stripped = stripped[1:]
    if stripped.endswith('|'):
        stripped = stripped[:-1]
    return [c.strip() for c in re.split(r'(?<!\\)\|', stripped)]


def _is_separator_row(cells):
    return bool(cells) and all(re.fullmatch(r':?-{2,}:?', c) for c in cells if c) and any('-' in c for c in cells)


def parse_rows(text, kind):
    """Read the recorded commit from the SHA column or a legacy inline stamp."""
    table_lines = row_sections(text)[kind]
    if not table_lines:
        return []
    stamp_col, sha_col, folders_col, start = None, None, None, 0
    if len(table_lines) >= 2 and _is_separator_row(_split_table_row(table_lines[1])):
        headers = [h.lower() for h in _split_table_row(table_lines[0])]
        for i, h in enumerate(headers):
            if stamp_col is None and re.search(r'\b(stamp|result|status)\b', h):
                stamp_col = i
            if sha_col is None and re.search(r'\b(sha|commit)\b', h):
                sha_col = i
            if folders_col is None and re.search(r'\b(folder|folders|route|routes|path|paths|scope)\b', h):
                folders_col = i
        start = 2
    rows = []
    for line in table_lines[start:]:
        cells = _split_table_row(line)
        if _is_separator_row(cells):
            continue
        stamp_src = cells[stamp_col] if stamp_col is not None and stamp_col < len(cells) else line
        match = re.search(r'\b(%s)\b' % '|'.join(STAMPS), stamp_src)
        if not match:
            continue
        if sha_col is not None:
            commit = cells[sha_col] if sha_col < len(cells) else ''
        else:
            commit = re.sub(r'^\s*(?:at\s+)?', '', stamp_src[match.end():])
        commit = commit.replace('`', '').strip()
        token = STAMP_COMMIT.fullmatch(commit)
        repo = token['repo'] if token else None
        sha = token['sha'] if token else None
        folders = parse_route_folders(cells[folders_col]) if folders_col is not None and folders_col < len(cells) else []
        rows.append(dict(id=cells[0], stamp=match[1], repo=repo or LOCAL_REPO, sha=sha, folders=folders))
    return rows


def evidence_tips(text, tip):
    """Freeze each candidate once. Never infer a repository from a SHA."""
    tips = {LOCAL_REPO: ((), tip)}
    for name, path, ref in REPO.findall(text):
        if name in tips:
            tips[name] = ((), 'unknown: duplicate repository ' + name)
            continue
        path = path.rstrip()
        here = ('-C', path)
        if not Path(path).is_absolute() or not (Path(path) / '.git').exists():
            sha = 'unknown: expected an absolute checkout root at ' + path
        else:
            sha = optional(lambda: git(*here, 'rev-parse', '--verify', '--end-of-options', ref + '^{commit}'))
        tips[name] = (here, sha)
    return tips


def candidate_lines(tips):
    return [f'- {name} candidate: `{ref}`' for name, (_, ref) in tips.items() if name != LOCAL_REPO]


def evaluate_rows(text, kind, tips):
    """Tests apply only to their candidate. Journey proofs carry across unrelated changes."""
    diff_cache = {}
    results = []
    for row in parse_rows(text, kind):
        entry = dict(row, validity=None, resolved_sha=None, commit_time=None, changed_files=[], reason=None)
        results.append(entry)
        if row['stamp'] != 'PROVEN':
            continue
        repo = row['repo']
        entry['validity'] = 'unscoped'
        if repo not in tips:
            entry['reason'] = 'declare Repo: %s <checkout> <candidate-ref> in ROWS.md' % repo
            continue
        here, tip_sha = tips[repo]
        if not tip_sha or tip_sha.startswith('unknown:'):
            entry['reason'] = tip_sha or 'tip unknown'
            continue
        if not row['sha']:
            entry['reason'] = 'expected one [repo] sha per row'
            continue
        try:
            row_sha = git(*here, 'rev-parse', '--verify', row['sha'] + '^{commit}')
        except ValueError:
            entry['validity'] = 'voided'
            entry['reason'] = 'unresolvable sha ' + row['sha']
            continue
        entry['resolved_sha'] = row_sha
        if kind == 'test':
            entry['validity'] = 'valid' if row_sha == tip_sha else 'off-tip'
            continue
        try:
            for folder in row['folders']:
                git(*here, 'cat-file', '-e', row_sha + ':' + folder.rstrip('/'))
        except ValueError:
            entry['reason'] = f'route missing in {repo} at stamped commit: {folder}. Use tracked source inputs.'
            continue
        if row_sha != tip_sha:
            if not row['folders']:
                entry['reason'] = 'no route folders declared'
                continue
            key = (repo, row_sha)
            if key not in diff_cache:
                diff_cache[key] = git(*here, 'diff', '--no-renames', '--name-only', row_sha + '..' + tip_sha).splitlines()
            touched = [f for f in diff_cache[key]
                       if path_in_folders(f, row['folders'])]
            if touched:
                entry['validity'] = 'voided'
                entry['changed_files'] = touched
                entry['reason'] = '%d file%s changed since %s' % (len(touched), '' if len(touched) == 1 else 's', row_sha[:8])
                continue
        entry['validity'] = 'valid'
        entry['commit_time'] = dt.datetime.fromisoformat(git(*here, 'log', '-1', '--format=%cI', row_sha))
    return results


def sha_label(row, key='sha'):
    prefix = row['repo'] + ' ' if row['repo'] != LOCAL_REPO else ''
    return prefix + (row[key][:8] if row[key] else 'no sha')


def journey_staleness(evaluated, whole, tips, now):
    """Measure age of and commits since the newest valid journey proof (or run start when 0 valid)."""
    import pulse as pulse_module
    valid_rows = [r for r in evaluated if r['validity'] == 'valid' and r['resolved_sha']]
    if valid_rows:
        newest = max(valid_rows, key=lambda r: r['commit_time'])
        hours = max((now - newest['commit_time']).total_seconds() / 3600, 0.0)
        here, tip_sha = tips[newest['repo']]
        commits = int(git(*here, 'rev-list', '--count', newest['resolved_sha'] + '..' + tip_sha))
        return dict(valid_count=len(valid_rows), newest_sha=sha_label(newest, 'resolved_sha'),
                    newest_id=newest['id'], hours_since_valid=hours, commits_since_valid=commits)
    _, tip_sha = tips[LOCAL_REPO]
    whole_sha = git('rev-parse', '--verify', whole + '^{commit}') if whole and not whole.startswith('unknown:') else None
    if whole_sha and tip_sha and not tip_sha.startswith('unknown:'):
        commits = int(git('rev-list', '--count', whole_sha + '..' + tip_sha))
        if commits > 0:
            first_iso = git('log', '--reverse', '--format=%cI', whole_sha + '..' + tip_sha).splitlines()[0]
            since_time = dt.datetime.fromisoformat(first_iso)
        else:
            since_time = pulse_module.when(whole_sha)
        hours = max((now - since_time).total_seconds() / 3600, 0.0)
        return dict(valid_count=0, newest_sha=None, newest_id=None,
                    hours_since_valid=hours, commits_since_valid=commits)
    return dict(valid_count=0, newest_sha=None, newest_id=None,
                hours_since_valid=None, commits_since_valid=0)


def parse_cycle_journey_state(text):
    """Read `(valid_count, newest_valid_sha)` from a prior cycle report, or None if it has no journey rows."""
    rows_sec = text.split('## Rows', 1)[1].split('\n## ', 1)[0] if '## Rows' in text else ''
    jm = re.search(r'^- journey rows: (.+)$', rows_sec, re.M)
    if not jm:
        return None
    vm = re.search(r'\bvalid (\d+)\b', jm[1])
    if vm:
        valid = int(vm[1])
    else:
        pm = re.search(r'\bPROVEN (\d+)\b', jm[1])
        valid = int(pm[1]) if pm else 0
    nm = re.search(r'newest valid journey:.*?\(`((?:[\w.-]+ )?[0-9a-f]{7,64})`', rows_sec)
    newest = nm[1] if nm and valid > 0 else None
    return (valid, newest)


def cycles_without_new_valid(prior_states, current_state, commits_since_valid):
    """Count consecutive cycles (including current) without a new valid journey proof landing."""
    states = [s for s in prior_states if s is not None] + [current_state]
    stale = 0
    for i in range(len(states) - 1, -1, -1):
        valid, newest = states[i]
        if valid > 0:
            if i == 0:
                if len(states) == 1 and commits_since_valid > 0:
                    stale += 1
                break
            prev_valid, prev_newest = states[i - 1]
            if valid > prev_valid or (newest is not None and newest != prev_newest):
                break
        stale += 1
    return stale


def done_report(run_dir, text, evaluated, map_path=None):
    lock = run_dir / 'done.json'
    if not lock.is_file():
        raise ValueError('run cycle.py --init <run-dir> --map <approved-map> before starting')
    local = run_dir / 'MAP.md'
    required = json.loads(lock.read_text(encoding='utf-8'))
    for path in {local, map_path or local}:
        if outcomes(path.read_text(encoding='utf-8')) != required:
            raise ValueError(f'{path} differs from the approved outcomes in done.json')
    entries = collections.defaultdict(list)
    table = row_sections(text)['journey']
    if (len(table) < 2 or _split_table_row(table[0]) != _split_table_row(JOURNEY_HEADER)
            or not _is_separator_row(_split_table_row(table[1]))):
        raise ValueError('restore the seeded Journey rows header in ROWS.md')
    for line in table[2:]:
        cells = _split_table_row(line)
        if cells[0] in required:
            entries[cells[0]].append(cells)
    proofs = {r['id']: r for r in evaluated}
    gaps = []
    for key, promise in required.items():
        rows = entries[key]
        proof = proofs.get(key)
        if not rows:
            reason = 'missing'
        elif len(rows) > 1:
            reason = 'duplicate ID, update the seeded row in place'
        elif len(rows[0]) != 6 or not proof or rows[0][1] != proof['stamp']:
            reason = 'invalid journey row'
        elif proof['stamp'] != 'PROVEN':
            reason = proof['stamp']
        elif proof['validity'] != 'valid':
            reason = proof['reason'] or proof['validity']
        elif not rows[0][3] or not rows[0][5]:
            reason = 'missing lane or observation'
        else:
            continue
        gaps.append(f'- {key} ({reason}) {promise}')
    return not gaps, '\n'.join([f'{len(required) - len(gaps)}/{len(required)} outcomes proven', *gaps])


def format_rows_section(rows_path, whole, tip, now, prior_cycle_texts=(), map_path=None):
    """Format `## Rows` with valid/voided journey proof checks, `ROWS.md` age, and informational plateau sensor."""
    text = rows_path.read_text(encoding='utf-8')
    fmt = lambda found: ', '.join('%s %d' % (k, found[k]) for k in STAMPS)
    kinds = row_kinds(text)
    out = [fmt(row_counts(text))]
    tips = evidence_tips(text, tip)
    out.extend(candidate_lines(tips))
    evaluated = []
    for k, v in sorted(kinds.items()):
        rows = evaluate_rows(text, k, tips)
        if k == 'journey':
            evaluated = rows
        counts = collections.Counter(r['validity'] for r in rows)
        breakdown = 'valid %d, voided %d' % (counts['valid'], counts['voided'])
        for state in ('off-tip', 'unscoped'):
            if counts[state]:
                breakdown += ', %s %d' % (state, counts[state])
        out.append('- %s rows: %s (%s)' % (k, fmt(v), breakdown))
        for r in rows:
            if not r['reason']:
                continue
            sample = ''
            if r['changed_files']:
                shown = ', '.join(r['changed_files'][:3])
                extra = ' (+%d more)' % (len(r['changed_files']) - 3) if len(r['changed_files']) > 3 else ''
                sample = ': ' + shown + extra
            out.append('  - %s %s (`%s`): %s%s' % (r['validity'], r['id'], sha_label(r), r['reason'], sample))
    rows_age_h = max((now.timestamp() - rows_path.stat().st_mtime) / 3600, 0.0)
    if evaluated:
        stale_info = journey_staleness(evaluated, whole, tips, now)
        if stale_info['newest_sha']:
            out.append('- ROWS.md age: %.1f h | newest valid journey: %.1f h ago (`%s`, %s), %d commit%s since' % (
                rows_age_h, stale_info['hours_since_valid'], stale_info['newest_sha'], stale_info['newest_id'],
                stale_info['commits_since_valid'], '' if stale_info['commits_since_valid'] == 1 else 's'))
        elif stale_info['hours_since_valid'] is not None:
            out.append('- ROWS.md age: %.1f h | newest valid journey: none (%.1f h without valid proof, %d commit%s since base)' % (
                rows_age_h, stale_info['hours_since_valid'],
                stale_info['commits_since_valid'], '' if stale_info['commits_since_valid'] == 1 else 's'))
        else:
            out.append('- ROWS.md age: %.1f h | newest valid journey: none' % rows_age_h)
        prior_states = [parse_cycle_journey_state(t) for t in prior_cycle_texts]
        current_state = (stale_info['valid_count'], stale_info['newest_sha'])
        stale_cycles = cycles_without_new_valid(prior_states, current_state, stale_info['commits_since_valid'])
        if (stale_info['commits_since_valid'] > 0
                and stale_info['hours_since_valid'] is not None
                and stale_cycles >= 2
                and stale_info['hours_since_valid'] >= 2.0):
            out.append('SIGNAL: PLATEAU — %d commit%s since last valid journey proof; no new valid journey proof in %d cycles / %.1f h' % (
                stale_info['commits_since_valid'], '' if stale_info['commits_since_valid'] == 1 else 's',
                stale_cycles, stale_info['hours_since_valid']))
    else:
        out.append('- ROWS.md age: %.1f h' % rows_age_h)
    done = optional(lambda: done_report(rows_path.parent, text, evaluated, map_path)[1])
    return '\n'.join([*out, '', '## Done when', '', done])


def resolve(name, refs):
    """A map may name a slice (`P1-undo`) where git has `crusade/fans-P1-undo`: the one ref ending in it."""
    if name in refs:
        return name
    hits = [r for r in refs if re.search(r'[/-]' + re.escape(name) + '$', r)]
    return hits[0] if len(hits) == 1 else name


def merged_name(name, merged_subjects):
    """A merge subject names the branch, and a slice id ends it (k2/store must not match k2/store-sweeps)."""
    return bool(re.search(r'(?:^|[\s/\'"-])' + re.escape(name) + r'(?![\w-])', merged_subjects, re.M))


def wave_rows(map_text, merged_subjects, refs):
    """Enumerate branch hands; only an explicit declaration states wave status."""
    rows = []
    statuses = dict(re.findall(r'^Wave-Status:\s*(\S+)\s+(ACTIVE|CLOSED)\s*$', map_text, re.M))
    for n, rest in re.findall(r'^\W*Wave:\s*(\S+)[ \t]+(.+)$', map_text, re.M):
        rest = re.split(r'blockers?:', rest, flags=re.I)[0]
        tokens = list(dict.fromkeys(re.findall(r'[\w.-]+(?:/[\w./-]+)?', rest)))
        # a word is a branch when it names one: a path with a slash, a ref, or a merge
        branches = [b for b in tokens if '/' in b or resolve(b, refs) in refs or merged_name(b, merged_subjects)]
        merged = [b for b in branches if merged_name(b, merged_subjects)]
        started = [b for b in branches if resolve(b, refs) in refs or b in merged]
        rows.append(dict(n=n, total=len(branches), merged=len(merged), started=len(started),
                         status=statuses.get(n, 'UNKNOWN')))
    return rows


def invented_messages(db, root, since):
    """Incoming messages the root wrote into its own replies since `since`: (messages, replies). T3 never stores one there."""
    counts = [len(re.findall(r'^\s*<USER_REQUEST>\s*$', json.loads(p).get('text') or '', re.M)) for p, in db.execute(
        "select payload_json from orchestration_v2_projection_messages where thread_id=? and role='assistant' "
        "and updated_at>=? and instr(payload_json, '<USER_REQUEST>')", (root, since))]
    return sum(counts), sum(c > 0 for c in counts)


def invented_warning(root, since):
    with contextlib.closing(sqlite3.connect(DB.as_uri() + '?mode=ro', uri=True)) as db:
        messages, replies = invented_messages(db, root, since)
    return messages and ('**INVENTED MESSAGES: %d in %d of the root\'s own replies since %s. Nobody sent them. Stop, move the root '
                         'to another model, and withdraw every order that rests on one.**' % (messages, replies, since))


def pending_requests(db, running, now):
    """Requests a running thread is blocked on. No agent can approve one, so the root restarts the thread."""
    if not running:
        return []
    rows = db.execute('select thread_id, kind, created_at from orchestration_v2_projection_runtime_requests '
                      "where status='pending' and thread_id in (%s)" % ','.join('?' * len(running)), list(running))
    return [dict(thread=running[t], kind=k, minutes=round((now - ts(c)).total_seconds() / 60, 1)) for t, k, c in rows]


def thread_snapshot(root, now):
    # retro's descendant helper excludes manual forks; a cycle needs every descendant.
    with contextlib.closing(sqlite3.connect(DB.as_uri() + '?mode=ro', uri=True)) as db:
        db.execute('BEGIN')
        rows = {t: dict(json.loads(p), title=title) for t, title, p in db.execute(
            'select thread_id, title, payload_json from orchestration_v2_projection_threads')}
        if root not in rows:
            raise ValueError('root thread not found: ' + root)
        ids = {root}
        while True:
            more = {t for t, p in rows.items() if (p.get('lineage') or {}).get('parentThreadId') in ids}
            if more <= ids:
                break
            ids |= more
        result = []
        for tid in sorted(ids - {root}):
            p = rows[tid]
            runs = db.execute('select status, requested_at, completed_at from '
                              'orchestration_v2_projection_runs where thread_id=? '
                              'order by requested_at desc, ordinal desc', (tid,)).fetchall()
            active = [r for r in runs if r[0] in ('running', 'queued', 'pending', 'starting') and not r[2]]
            ended = next((r for r in runs if r[2]), None)
            direct = (p.get('lineage') or {}).get('parentThreadId') == root
            role = ROLES.search(p['title'] or '') if direct else None
            result.append(dict(id=tid, title=p['title'], branch=p.get('branch'),
                               role=role[1].lower() if role else None, running=bool(active),
                               minutes_running=round((now - ts(min(r[1] for r in active))).total_seconds() / 60, 1) if active else None,
                               since_end=round((now - ts(ended[2])).total_seconds() / 60, 1) if ended else None,
                               failed=ended[0] == 'failed' if ended else None))
        # a request left by an ended turn is orphaned, not a block
        waiting = pending_requests(db, {r['id']: r['title'] for r in result if r['running']}, now)
        return result, waiting


def partner_rows(threads, run_dir, tip):
    history = optional(lambda: git('rev-list', '--first-parent', tip).splitlines())
    rows = []
    for thread in threads:
        if not thread['role']:
            continue
        row = dict(thread, behind=None)
        if row['role'] == 'implementor':  # it trails no tip: it ends with its wave
            rows.append(dict(row, read=row['title']))
            continue
        path = run_dir / 'last-read' / (row['role'] + '.sha')
        if not path.exists():
            row['read'] = 'no file'
        else:
            def last_read():
                raw = path.read_text(encoding='utf-8').strip()
                sha = git('rev-parse', '--verify', raw + '^{commit}')
                if isinstance(history, str):
                    raise ValueError(history)
                if sha not in history:
                    raise ValueError('last-read is not on tip first-parent history')
                row['behind'] = history.index(sha)
                return '%s (%d behind)' % (raw, row['behind'])
            row['read'] = optional(last_read)
        rows.append(row)
    return rows


def branch_rows(tip, base, threads, branch=None):
    names = git('for-each-ref', '--format=%(refname:short)', '--no-merged=' + tip, 'refs/heads').splitlines()
    if branch and branch not in ('main', 'master'):
        prefix = branch + '-'
    else:
        merged = git('log', '--first-parent', '--merges', '--format=%s', base + '..' + tip if base != tip else tip)
        prefixes = collections.Counter()
        for line in merged.splitlines():
            # The implementor's merge subject names its slice, including deleted refs.
            match = re.match(r"Merge\s+(?:branch\s+)?['\"]?([\w.-]+/)[\w./-]+", line, re.I)
            if match:
                prefixes[match[1]] += 1
        if not prefixes:
            raise ValueError('no run branch prefix in merge subjects')
        # Once main contains the run, its merge-base is the tip: use the latest slice,
        # not a larger, older campaign elsewhere in the integration branch's history.
        prefix = next(iter(prefixes)) if base == tip else prefixes.most_common(1)[0][0]
    rows = []
    for name in names:
        if not name.startswith(prefix):
            continue
        owners = [t for t in threads if t['branch'] == name]
        if not owners and prefix == 't3/':  # the harness's shared prefix: only the run's own threads mark a run branch
            continue
        running = any(t['running'] for t in owners) if owners else None
        rows.append(dict(name=name, has_commits=True, merged=False, running=running))
    return rows


def pulse(previous, tip, map_path):
    if previous == tip:
        return 'no new commits'
    args = [sys.executable, str(Path(__file__).with_name('pulse.py')), previous, tip]
    if map_path:
        args += ['--map', str(map_path)]
    p = subprocess.run(args, capture_output=True, text=True, encoding='utf-8', errors='replace', timeout=300)
    # Exit 1 is pulse's normal signal for a rising ratchet, not a failed measurement.
    if p.returncode not in (0, 1) or p.stderr.strip():
        return (p.stdout.rstrip() + '\n' if p.stdout else '') + unknown(p.stderr or 'pulse exited %d' % p.returncode)
    return p.stdout.rstrip() or unknown('pulse printed nothing')


def main(argv=None, now=None):
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('run_dir', nargs='?', type=Path)
    modes = parser.add_mutually_exclusive_group()
    modes.add_argument('--init', action='store_true', help='Scaffold a run. With --map, freeze Done when and seed journey rows')
    modes.add_argument('--check-done', action='store_true',
                       help='Require valid proof for every approved outcome at --branch <candidate SHA>')
    parser.add_argument('--force', action='store_true', help='Overwrite existing files during --init')
    modes.add_argument('--check-driver-branch', metavar='REF',
                       help='Verify a driver branch touches zero production files')
    parser.add_argument('--root')
    parser.add_argument('--branch')
    parser.add_argument('--map', type=Path, help='Approved MAP.md (defaults to the run copy). Use "- id: outcome" under "## Done when"')
    parser.add_argument('--base')
    parser.add_argument('--if-older-than', type=float)
    args = parser.parse_args(argv)
    if args.init:
        if args.run_dir is None:
            parser.error('run_dir is required with --init')
        try:
            return init_run_dir(args.run_dir, base=args.base, force=args.force, map_path=args.map)
        except (ValueError, OSError) as exc:
            parser.error(str(exc))
    if args.check_driver_branch:
        return check_driver_branch(args.check_driver_branch, base=args.base)
    if args.check_done:
        if args.run_dir is None or not args.branch:
            parser.error('expected --check-done <run-dir> --branch <candidate SHA>')
        try:
            tip = git('rev-parse', '--verify', '--end-of-options', args.branch + '^{commit}')
            text = (args.run_dir / 'ROWS.md').read_text(encoding='utf-8')
            tips = evidence_tips(text, tip)
            passed, report = done_report(args.run_dir, text, evaluate_rows(text, 'journey', tips), args.map)
        except (ValueError, OSError, subprocess.SubprocessError) as exc:
            parser.error(str(exc))
        print(tip, *candidate_lines(tips), report, sep='\n')
        return 0 if passed else 1
    if args.run_dir is None or not args.root or not args.branch:
        parser.error('cycle reports require run_dir, --root and --branch')
    local_map = args.run_dir / 'MAP.md'
    if args.map is None and local_map.is_file():
        args.map = local_map
    base_file = args.run_dir / 'base.sha'
    if not args.base and base_file.exists():
        # merge-base with main drifts once main is merged into the run's branch
        args.base = base_file.read_text(encoding='utf-8').strip()
    now = now or dt.datetime.now(dt.timezone.utc)
    directory = args.run_dir / 'cycle'
    files = cycle_files(directory)
    tip = optional(lambda: git('rev-parse', '--verify', args.branch + '^{commit}'))
    previous = optional(lambda: read_tip(files[-1])) if files else optional(
        lambda: git('rev-parse', '--verify', args.base + '^{commit}') if args.base else git('merge-base', args.branch, 'main'))
    if files and args.if_older_than is not None:
        age = (now.timestamp() - files[-1].stat().st_mtime) / 60
        if age < args.if_older_than and not tip.startswith('unknown:') and tip == previous:
            rows = args.run_dir / 'ROWS.md'
            inputs = [rows, args.run_dir, local_map, args.run_dir / 'done.json', args.map or local_map]
            if rows.is_file() and all(p.stat().st_mtime <= files[-1].stat().st_mtime for p in inputs if p.exists()):
                tips = evidence_tips(rows.read_text(encoding='utf-8'), tip)
                previous_report = files[-1].read_text(encoding='utf-8')
                if all(line in previous_report for line in candidate_lines(tips)):
                    return 0
    n = next_n(directory)
    subject = optional(lambda: git('log', '-1', '--format=%s', tip))
    since = re.search(r'^UTC: (\S+) (\S+)', files[-1].read_text(encoding='utf-8'), re.M) if files else None
    warning = optional(lambda: invented_warning(args.root, '%sT%s' % since.groups() if since else ''))
    lines = ['# Cycle %d' % n, ''] + ([warning, ''] if warning else []) + ['UTC: ' + now.strftime('%Y-%m-%d %H:%M:%S %Z'),
             'Local: ' + now.astimezone().strftime('%Y-%m-%d %H:%M:%S %Z (%z)'),
             'Branch: ' + args.branch, 'Tip: `%s` (%s) %s' % (tip, tip[:8], subject),
             'Previous tip: ' + previous, '', '## Merged since the last cycle', '']
    lines.append(optional(lambda: git('log', '--first-parent', '--merges', '--reverse', '--format=%h %s', previous + '..' + tip)) or 'none')
    whole = optional(lambda: git('rev-parse', args.base + '^{commit}') if args.base else git('merge-base', args.branch, 'main'))
    map_text = optional(lambda: args.map.read_text(encoding='utf-8')) if args.map else ''
    lines += ['', '## Run so far', '', optional(lambda: run_so_far_text(whole, tip, args.map, map_text))]
    def waves():
        subjects = git('log', '--first-parent', '--merges', '--format=%s', whole + '..' + tip) if whole != tip else ''
        rows = wave_rows(map_text, subjects, git('for-each-ref', '--format=%(refname:short)', 'refs/heads').splitlines())
        if not rows: return 'unknown: the map has no `Wave: <n> <branches>` line'
        return '\n'.join(['%d of %d explicitly closed' % (sum(r['status'] == 'CLOSED' for r in rows), len(rows))] + [
            '- wave %s: %s; branch hands %d of %d merged, %d started' % (r['n'], r['status'], r['merged'], r['total'], r['started']) for r in rows])
    lines += ['', '## Waves', '', optional(waves) if args.map else 'no map']
    prior_cycle_texts = [p.read_text(encoding='utf-8') for p in files]
    lines += ['', '## Rows', '', optional(lambda: format_rows_section(
        args.run_dir / 'ROWS.md', whole, tip, now, prior_cycle_texts, args.map))]
    def counted_backlog():
        found = backlog_counts((args.run_dir / 'BACKLOG.md').read_text(encoding='utf-8'))
        return ', '.join('%s %d' % (k, found[k]) for k in STATES)
    lines += ['', '## Backlog', '', optional(counted_backlog)]
    lines += ['', '## Pulse', '', optional(lambda: pulse(previous, tip, args.map)), '', '## Partners', '']
    snapshot = optional(lambda: thread_snapshot(args.root, now))
    threads, waiting = snapshot if isinstance(snapshot, tuple) else (snapshot, snapshot)
    partners = partner_rows(threads, args.run_dir, tip) if isinstance(threads, list) else []
    if isinstance(threads, str):
        lines.append(threads)
    else:
        for p in partners:
            ended = '%s min since end' % p['since_end'] if p['since_end'] is not None else 'unknown: no ended run'
            failed = str(p['failed']).lower() if p['failed'] is not None else 'unknown: no ended run'
            lines.append('- %s: %s; %s; last failed: %s; %s' % (
                p['role'], 'running' if p['running'] else 'idle', ended, failed, p['read']))
        if not partners:
            lines.append('none')
    lines += ['', '## Waiting on a request', '']
    lines += (['- %s: %s request open %s min' % (w['thread'], w['kind'], w['minutes']) for w in waiting]
              or ['none']) if isinstance(waiting, list) else [waiting]
    lines += ['', '## Children running', '']
    lines += (['- %s: %s min' % (t['title'], t['minutes_running']) for t in threads
               if t['running'] and not t['role']] or ['none']) if isinstance(threads, list) else [threads]
    estimates = optional(lambda: re.findall(r'Estimate:\s*(\S+)\s+[\d.]+h', map_text)) if args.map and not map_text.startswith('unknown:') else map_text if args.map else []
    refs = optional(lambda: git('for-each-ref', '--format=%(refname:short)').splitlines())
    # Prefix inference needs the whole run, even when this cycle has no new merges.
    base = optional(lambda: git('rev-parse', args.base + '^{commit}') if args.base else git('merge-base', args.branch, 'main'))
    branches = optional(lambda: branch_rows(tip, base, threads if isinstance(threads, list) else [], branch=args.branch))
    subjects = optional(lambda: git('log', '--first-parent', '--merges', '--format=%s', base + '..' + tip))
    if isinstance(estimates, list) and isinstance(refs, list):
        done = subjects if isinstance(subjects, str) and not subjects.startswith('unknown:') else ''
        estimates = [resolve(e, refs) for e in estimates if not merged_name(e, done)]
    counts = three_counts(estimates if isinstance(estimates, list) else [], refs if isinstance(refs, list) else [],
                          branches if isinstance(branches, list) else [], partners)
    for title, items, error in (
        ('Slices not started', counts[0], estimates if isinstance(estimates, str) else refs if isinstance(refs, str) and args.map else None),
        ('Checked and unmerged', counts[1], branches if isinstance(branches, str) else None),
        ('Partners behind with nothing running', counts[2], threads if isinstance(threads, str) else next(
            (p['read'] for p in partners if p['read'].startswith('unknown:')), None)),
    ):
        lines += ['', '## ' + title, '']
        if error:
            lines.append(error)
        else:
            lines.append(str(len(items)))
            lines += ['- ' + item for item in items] or ['no map' if title == 'Slices not started' and not args.map else 'none']
    lines.append('')
    directory.mkdir(parents=True, exist_ok=True)
    path = directory / ('%d.md' % n)
    with path.open('x', encoding='utf-8', newline='\n') as out:
        out.write('\n'.join(lines))
    print(path)
    return 0


if __name__ == '__main__':
    sys.exit(main())
