#!/usr/bin/env python3
"""Checks the skill set's invariants and projects shared core skills to Pea.

Run from anywhere: python .agents/skills/check.py [--fix]
"""
import collections
import glob
import io
import json
import os
import re
import sys

HERE = os.path.dirname(os.path.abspath(__file__))
REPO = os.path.dirname(os.path.dirname(HERE))
sys.path.insert(0, os.path.join(REPO, 'tools'))
import workstation  # noqa: E402  (the one owner of per-clone wiring)

PEA_CORE_OUT = os.path.join(REPO, 'ts', 'packages', 'mcps', 'src', 'pea', 'core-skills.generated.ts')

SCOPES = ('core', 'general', 'repo')
DIR_RE = re.compile(r'^[a-z][a-z0-9-]*$')

# Repo-specific tokens forbidden in portable (`core` and `general` outside `## This repo`) skills.
REPO_TOKENS = re.compile(
    r'\bPe\.[A-Za-z]|\bpe-revit\b|\bRevit\b|\bHerd\w*|\bpnpm\b|\bdotnet\b|\btmux\b'
    r'|(?<![\w/.-])(?:docs|packages|apps|source|tools)/|\.artifacts/|\.agents/|\.claude/'
    r'|\.ps1\b|searchParams|\bReact\b|useState|\bvitest\b'
)
# Additional software-engineering/git tokens forbidden in `core` skills shared with Pea.
CORE_EXTRA_FORBIDDEN = re.compile(r'\bgit\b|\bworktree\b|\bcommit\b|\bSHA\b|\bPR\b|\brepo\b|\btsx?\b|\bjsx\b|\bnpm\b')

# Tailnet hostnames and absolute per-user home paths (Windows, macOS, Linux) must never leak into docs or guidance.
PORTABLE_LEAKS = re.compile(
    r'\b(?:[a-z0-9-]+\.)+ts\.net\b'
    r'|\b[A-Za-z]:[/\\]+Users[/\\]+[A-Za-z0-9_][A-Za-z0-9._-]*'
    r'|(?-i:(?<![A-Za-z0-9._:-])/(?:home|Users)/[A-Za-z0-9_][A-Za-z0-9._-]*)',
    re.I,
)
# Personal hosts, fleet tooling, and billing that belong to user-global config, never this repo.
PERSONAL_LEAKS = re.compile(
    r'kp-pc|pe-workbench|taila03488|kaitp|t3_environment_links|t3_thread_handoff|PE_WORKBENCH|Hetzner'
    r'|\brex\b|\bfleet\b|\bhelium\b|\braycast\b|\$[0-9]+/mo|' + PORTABLE_LEAKS.pattern,
    re.I,
)
LEAK_SCAN = ('AGENTS.md', 'CLAUDE.md', os.path.join('docs', 'BUILD.md'))
LEAK_SKIP = ('LEDGER.md', 'check.py', 'test_check.py')


def _scan_files(repo, paths, pattern):
    for fp in sorted(paths):
        try:
            with io.open(fp, encoding='utf-8') as f:
                text = f.read()
        except (OSError, UnicodeDecodeError):
            continue
        rel = os.path.relpath(fp, repo).replace('\\', '/')
        for n, line in enumerate(text.splitlines(), 1):
            for m in pattern.finditer(line):
                yield rel, n, m.group(0)


def personal_leaks(repo=REPO):
    guidance = [os.path.join(repo, p) for p in LEAK_SCAN]
    agents_dir = os.path.join(repo, '.agents')
    if os.path.isdir(agents_dir):
        for root_dir, subdirs, files in os.walk(agents_dir):
            subdirs[:] = [d for d in subdirs if d != '__pycache__']
            guidance += [os.path.join(root_dir, f) for f in files if f not in LEAK_SKIP]
    seen = {os.path.normcase(os.path.abspath(p)) for p in guidance}
    yield from _scan_files(repo, guidance, PERSONAL_LEAKS)

    docs_paths = []
    docs_dir = os.path.join(repo, 'docs')
    if os.path.isdir(docs_dir):
        for root_dir, subdirs, files in os.walk(docs_dir):
            subdirs[:] = [d for d in subdirs if d != '__pycache__']
            for f in files:
                if f in LEAK_SKIP:
                    continue
                fp = os.path.join(root_dir, f)
                if os.path.normcase(os.path.abspath(fp)) not in seen:
                    docs_paths.append(fp)
    yield from _scan_files(repo, docs_paths, PORTABLE_LEAKS)


# Retired skill names that must not appear as backticked routes.
RETIRED = re.compile(
    r'`(index|reflect|prove|purge|diagnose|teach|tune|relay|mine|control'
    r'|triangulate|demiurge|goal|research|write|ground|realy)`'
)
# Retired kind-prefixed directory paths that must not linger in scripts or satellites.
STALE_DIR_PREFIX = re.compile(r'\.agents/skills/(?:root|lens|loop|pass|slot)\.[a-z0-9-]+')
# Retired user-facing trigger words that must still route to some live skill's description.
REQUIRED_ROUTED_TRIGGERS = ('handoff', 'purge', 'prune', 'prove', 'teach')
SLASH = re.compile(r'["`]/([a-z][a-z0-9-]*)["`]')
SLASH_OK = {'usage', 'tmp'}

fails, fixes = [], []


def fail(where, msg):
    fails.append('%s: %s' % (where, msg))


def read(p):
    return io.open(p, encoding='utf-8').read()


def frontmatter(text):
    m = re.match(r'^---\r?\n(.*?)\r?\n---\r?\n', text, re.S)
    return m.group(1) if m else None


def field(fm, key):
    m = re.search(r'^%s:\s*(.*)$' % key, fm, re.M)
    return m.group(1).strip() if m else None


def body_of(text):
    m = re.match(r'^---\r?\n.*?\r?\n---\r?\n', text, re.S)
    return text[m.end():] if m else text


def triggers(desc):
    if desc.startswith('"') and desc.endswith('"'):
        desc = desc[1:-1].replace('\\"', '"')
    return [p.lower() for p in re.findall(r'"([^"]+)"', desc) if p.strip()]


def render_pea_core_ts(core_skills):
    lines = [
        '// Generated from .agents/skills/<core>/SKILL.md by `python .agents/skills/check.py --fix`. Do not edit by hand.',
        'export const corePeaSkills = [',
    ]
    for name, text in core_skills:
        normalized = text.replace('\r\n', '\n').rstrip() + '\n'
        lines.append('  {')
        lines.append('    name: %s,' % json.dumps(name))
        lines.append('    content: %s,' % json.dumps(normalized))
        lines.append('  },')
    lines.append('] as const;')
    lines.append('')
    return '\n'.join(lines)


def main():
    do_fix = '--fix' in sys.argv
    dirs = sorted(d for d in os.listdir(HERE) if os.path.isdir(os.path.join(HERE, d)) and d[0] not in '._')
    skills = {}

    # 1. Flat kebab-case skill dirs, each with a SKILL.md
    for d in dirs:
        if not DIR_RE.match(d):
            fail(d, 'directory name must be flat lowercase kebab-case')
            continue
        path = os.path.join(HERE, d, 'SKILL.md')
        if not os.path.exists(path):
            fail(d, 'no SKILL.md')
            continue
        skills[d] = read(path)

    # 2. Frontmatter: name == dir, description present, scope in (core, general, repo), valid YAML quoting
    owners = collections.defaultdict(list)
    scopes = {}
    # Third-party skills installed by the `skills` CLI are recorded in skills-lock.json.
    lock = os.path.join(REPO, 'skills-lock.json')
    vendored = set(json.load(open(lock, encoding='utf-8')).get('skills', {})) if os.path.exists(lock) else set()
    for name, text in sorted(skills.items()):
        fm = frontmatter(text)
        if fm is None:
            fail(name, 'no frontmatter')
            continue
        if field(fm, 'name') != name:
            fail(name, 'frontmatter name %r != directory %r' % (field(fm, 'name'), name))
        desc = field(fm, 'description')
        if not desc:
            fail(name, 'no description')
        else:
            for t in triggers(desc):
                owners[t].append(name)
        scope = field(fm, 'scope')
        if scope is None and name in vendored:
            scopes[name] = 'vendored'  # upstream owns its frontmatter; editing it would break the lock hash
        elif scope not in SCOPES:
            fail(name, 'frontmatter scope %r must be one of %s' % (scope, SCOPES))
        else:
            scopes[name] = scope
        for line in fm.splitlines():
            m = re.match(r'^([a-z-]+):\s+(.*)$', line)
            if m and not m.group(2).startswith(('"', "'")) and ': ' in m.group(2):
                fail(name, 'frontmatter %s: has unquoted ": "; quote the value' % m.group(1))

    # 3. Unique trigger phrases + required retired-word routing
    for phrase, names in sorted(owners.items()):
        uniq = sorted(set(names))
        if len(uniq) > 1:
            fail('triggers', '%r is claimed by %s' % (phrase, ', '.join(uniq)))
    all_descs = ' '.join(field(frontmatter(t) or '', 'description') or '' for t in skills.values()).lower()
    for word in REQUIRED_ROUTED_TRIGGERS:
        if word not in all_descs:
            fail('triggers', 'retired trigger word %r no longer routes to any live skill description' % word)

    # 4. Portability & composability checks
    all_names = set(skills.keys())
    core_names = {n for n, s in scopes.items() if s == 'core'}
    for name, text in sorted(skills.items()):
        scope = scopes.get(name)
        if scope in ('repo', 'vendored', None):
            continue
        body = body_of(text)
        if scope == 'general':
            # Allow repo wiring strictly inside a `## This repo` section
            body = re.sub(r'^## This repo\b.*?(?=^## |\Z)', '', body, flags=re.S | re.M)
        hits = sorted(set(m.group(0).strip() for m in REPO_TOKENS.finditer(body)))
        if hits:
            fail(name, 'repo-specific token(s) in %s skill: %s' % (scope, ', '.join(hits)))
        if scope == 'core':
            extra = sorted(set(m.group(0).strip() for m in CORE_EXTRA_FORBIDDEN.finditer(body)))
            if extra:
                fail(name, 'git/repo term(s) in core skill shared with Pea: %s' % ', '.join(extra))
            non_core_refs = sorted(
                m for m in re.findall(r'`([a-z][a-z0-9-]*)`', body)
                if m in all_names and m not in core_names
            )
            if non_core_refs:
                fail(name, 'core skill cross-references non-core skill(s): %s' % ', '.join(non_core_refs))

    # 5. Dead retired skill names and unknown slash commands across skills, roles, and AGENTS.md
    texts = [(n, t) for n, t in skills.items()]
    for n in skills:
        for sat in glob.glob(os.path.join(HERE, n, '*.md')):
            if not sat.endswith('SKILL.md'):
                texts.append((n + '/' + os.path.basename(sat), read(sat)))
    for role in glob.glob(os.path.join(REPO, '.agents', 'roles', '*.md')):
        texts.append(('roles/' + os.path.basename(role), read(role)))
    texts.append(('AGENTS.md', read(os.path.join(REPO, 'AGENTS.md'))))
    for where, t in sorted(texts):
        b = body_of(t)
        for m in sorted(set(RETIRED.findall(b))):
            fail(where, 'references retired skill `%s`' % m)
        for m in sorted(set(SLASH.findall(b)) - all_names - SLASH_OK):
            fail(where, 'slash command /%s names no skill' % m)
    for root_dir, subdirs, files in os.walk(HERE):
        subdirs[:] = [d for d in subdirs if d not in ('__pycache__', 'corpus') or root_dir.endswith('scripts')]
        for fn in files:
            if not fn.endswith(('.md', '.py')) or fn in ('LEDGER.md', 'check.py'):
                continue
            fp = os.path.join(root_dir, fn)
            rel = os.path.relpath(fp, HERE).replace('\\', '/')
            for m in sorted(set(STALE_DIR_PREFIX.findall(read(fp)))):
                fail(rel, 'stale prefixed skill path %s' % m)

    # 6. Project `scope: core` skills into Pea's bundled core-skills.generated.ts
    core_list = [(n, skills[n]) for n in sorted(core_names)]
    want_ts = render_pea_core_ts(core_list)
    cur_ts = read(PEA_CORE_OUT) if os.path.exists(PEA_CORE_OUT) else None
    if cur_ts != want_ts:
        if do_fix:
            io.open(PEA_CORE_OUT, 'w', encoding='utf-8', newline='\n').write(want_ts)
            fixes.append('wrote %s from %d core skills' % (os.path.relpath(PEA_CORE_OUT, REPO), len(core_list)))
        else:
            fail('pea-core', '%s differs from core skills; run --fix' % os.path.relpath(PEA_CORE_OUT, REPO))

    # 7. Per-clone wiring (git hooks, the .claude/skills link): `mise run setup` applies the same
    # function, so --fix here repairs it and never holds a second copy of the logic.
    for wired in workstation.clone_wiring(REPO, fix=do_fix):
        if wired.state == 'fixed':
            fixes.append('%s: %s' % (wired.check, wired.detail))
        elif wired.state != 'ok':
            fail(wired.check, wired.detail)

    # 8. No personal machine, fleet, or billing names in repo guidance. User-global tooling owns them;
    # the repo states capabilities only (`execute`: exit 5 + NEEDS). Ledgers keep dated provenance.
    for rel, line_no, word in personal_leaks():
        fail(rel, 'line %d names %r; repo guidance states capabilities, not personal hosts or tools' % (line_no, word))

    for f in fixes:
        print('FIXED  ' + f)
    for f in fails:
        print('FAIL   ' + f)
    print('\n%d skills (%d core, %d general, %d repo, %d vendored), %d trigger phrases, %d failures' % (
        len(skills),
        sum(1 for s in scopes.values() if s == 'core'),
        sum(1 for s in scopes.values() if s == 'general'),
        sum(1 for s in scopes.values() if s == 'repo'),
        sum(1 for s in scopes.values() if s == 'vendored'),
        len(owners),
        len(fails),
    ))
    return 1 if fails else 0


if __name__ == '__main__':
    sys.exit(main())
