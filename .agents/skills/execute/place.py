"""Send heavy commands to Blacksmith or leave them with local admission.

    python machine.py run <kind> [--needs anywhere|windows|revit|desk] [--here] [--plan] [--allow-untracked] [--force] [--collect <glob>] -- <command>
    python place.py sweep [--plan]   remove idle offload branches older than two hours
    python place.py sdk-feed    configure NuGet for the private SDK feed
    python place.py setup       restore the SDK tool, solution and R24 add-in packages, then build the
                                native op catalog (run after `pnpm --dir ts install`)

The offload branch includes tracked changes. Use git add -N to include
a new file (untracked source/test files fail fast unless --allow-untracked is
passed). Keep credentials out of the snapshot and command arguments. Identical
passing (tree_sha, needs, cwd, argv) runs reuse their prior receipt unless
--force is passed. Write reports inside PE_OFFLOAD_DIR to bring them back.
"""
import argparse
import datetime as dt
import json
import os
import shutil
import subprocess
import sys
import tempfile
import time
import tomllib
import uuid
import xml.etree.ElementTree as ET
from contextlib import chdir
from pathlib import Path, PurePosixPath
from urllib.parse import urlencode

HERE = Path(__file__).resolve().parent
RUNNER_SCRIPT = ".agents/skills/execute/place.py"
UNTRACKED_GUARD_ROOTS = {
    "positive-energy-labs/Pe.Tools": ("ts/", "src/", "tests/", ".agents/"),
    "positive-energy-labs/Pe.Revit.Sdk": ("source/", "tests/", "scripts/", ".agents/"),
}
WORKFLOW = ".github/workflows/place.yml"
PREFIX = "refs/heads/offload/"
REPORTS = ".artifacts/offload"
ARTIFACT = "offload-reports"
COLLECT_LIMIT = 1 << 30  # 1 GiB accommodates an installer and receipts while bounding transfer size.
PRIVATE_NAMES = {".git", ".git-credentials", ".ssh", ".aws", ".azure", ".gnupg", ".docker", ".kube", ".nuget",
                 "nuget.config", ".npmrc", ".pypirc", ".netrc", "_netrc", ".pgpass", ".yarnrc.yml",
                 ".envrc", "credentials", "secrets", "credentials.json", "secrets.json", "token.json",
                 "auth.json", "kubeconfig", "id_rsa", "id_ed25519", "id_ecdsa", "id_dsa"}
PRIVATE_SUFFIXES = (".env", ".tfvars", ".pfx", ".p12", ".pem", ".key", ".pvk", ".snk", ".cer", ".crt",
                    ".der", ".jks", ".keystore", ".ppk", ".p8", ".asc")
EXIT_MARK = "::place-exit::"
MACHINE_NEEDS = ("anywhere", "windows", "revit", "desk")
SDK_FEED_NAME = "PeRevitSdkGitHub"
SDK_FEED_URL = "https://nuget.pkg.github.com/positive-energy-labs/index.json"


def validate_needs(needs):
    if needs not in MACHINE_NEEDS:
        raise ValueError(f"expected one of: {', '.join(MACHINE_NEEDS)}; got {needs!r}")


def decide(kind, needs=None, here=False):
    """Return the runner label (if available) and the reason for this placement."""
    table = tomllib.loads((HERE / "placement.toml").read_text("utf-8"))
    if needs is None:
        needs = table["kinds"].get(kind, "desk")
    validate_needs(needs)
    if here:
        return None, "--here"
    if needs == "desk":
        return None, "needs this desk"
    runner = table["machines"][needs]
    return (runner, f"needs {needs}") if runner else (None, f"the {needs} lane is not set up")


def route(argv):
    """Print a plan, run on Blacksmith, or pass the command to local admission."""
    split = argv.index("--") if "--" in argv else len(argv)
    head, command = argv[:split], argv[split + 1:]
    placement = argparse.ArgumentParser(add_help=False, allow_abbrev=False, exit_on_error=False)
    placement.add_argument("--needs", choices=MACHINE_NEEDS)
    placement.add_argument("--here", action="store_true")
    placement.add_argument("--plan", action="store_true")
    placement.add_argument("--allow-untracked", action="store_true")
    placement.add_argument("--force", action="store_true")
    placement.add_argument("--collect", action="append", default=[])
    try:
        options, head = placement.parse_known_args(head)
    except argparse.ArgumentError as error:
        print(f"place: {error}", file=sys.stderr)
        return 2, None
    kind = next((a for a in head if not a.startswith("-")), None)
    local = (None, head + ["--"] + command)
    kinds = tomllib.loads((HERE / "placement.toml").read_text("utf-8"))["kinds"]
    if kind not in kinds or (not options.plan and (not command or kind in ("revit-test", "revit-drive"))):
        return local  # the local runner owns the usage error and admit-only refusal
    workbench = os.environ.get("PE_WORKBENCH")
    if sys.platform == "win32" and workbench and kinds[kind] == "anywhere" and not options.here:
        message = (
            f"REFUSE {kind}: this machine is the Revit desk and {json.dumps(workbench)} is the workbench "
            'for portable work. Run it from the Linux checkout (execute skill, "Crossing machines"). '
            "Pass --here only when the check is about Windows itself."
        )
        if options.plan:
            print(message)
            return 0, None
        print(message, file=sys.stderr)
        return 4, None
    needs = options.needs or kinds[kind]
    if kind.startswith("revit-"):
        needs = "revit"
    runner, why = decide(kind, needs, options.here)
    message = f"place {kind}: {runner or 'this desk'} ({why})"
    if options.collect and not runner:
        print(f"place: --collect requires an offload runner ({why})", file=sys.stderr)
        return 2, None
    if options.plan:
        if options.collect:
            collect_sources(checkout_root(), options.collect)
        print(message)
        return 0, None
    print(message, file=sys.stderr)
    if not runner:
        return local
    return offload(needs, runner, command, options.collect,
                   allow_untracked=options.allow_untracked, force=options.force), None


def check_private(parts):
    names = tuple(component.casefold().rstrip(" .") for component in parts)
    for index, name in enumerate(names):
        if (name in PRIVATE_NAMES or name.startswith((".env.", "nuget.config.")) or name.endswith(PRIVATE_SUFFIXES)
                or names[index:index + 3] == (".config", "gh", "hosts.yml")
                or (name.startswith(".docker") and names[index + 1:index + 2] == ("config.json",))):
            raise ValueError(f"cannot collect credentials or signing files: {'/'.join(parts)!r}")


def checked_source(root, path):
    check_private(path.relative_to(root).parts)
    resolved = path.resolve()
    if not resolved.is_relative_to(root):
        raise ValueError(f"cannot collect outside the checkout: {path.relative_to(root).as_posix()!r}")
    check_private(resolved.relative_to(root).parts)
    return resolved


def collect_sources(root, patterns):
    if not isinstance(patterns, list) or any(not isinstance(pattern, str) for pattern in patterns):
        raise ValueError("--collect expects a list of checkout-relative globs")
    sources = {}
    for pattern in patterns:
        glob = PurePosixPath(pattern.replace("\\", "/"))
        if (not glob.parts or glob.is_absolute() or ":" in pattern or "\x00" in pattern
                or any(part.rstrip(" ") in (".", "..") or not part.rstrip(" .") for part in glob.parts)):
            raise ValueError(f"--collect requires a checkout-relative glob without '..': {pattern!r}")
        check_private(glob.parts)
        prefix = []
        for part in glob.parts:
            if any(wildcard in part for wildcard in "*?["):
                break
            prefix.append(part)
        checked_source(root, root.joinpath(*prefix))
        for path in root.glob(glob.as_posix()):
            source = checked_source(root, path)
            if source.is_file():
                sources[path.relative_to(root)] = source
    check_source_sizes(root, sources.values())
    return sources


def check_hardlink(root, path, status):
    if status.st_nlink > 1:
        raise ValueError(f"cannot collect a hardlinked file: {path.relative_to(root).as_posix()!r}")


def check_source_sizes(root, paths):
    size = 0
    for path in paths:
        status = path.stat()
        check_hardlink(root, path, status)
        size += status.st_size
    check_collect_size(size)


def check_collect_size(size):
    if size > COLLECT_LIMIT:
        raise ValueError(f"--collect exceeds the {COLLECT_LIMIT:,}-byte limit ({size:,} bytes)")


def stage_reports(root, reports, patterns):
    sources = collect_sources(root, patterns)
    # Carry over the visible PE_OFFLOAD_DIR reports without exposing its hidden files.
    for path in reports.rglob("*"):
        relative = path.relative_to(reports)
        if not any(part.startswith(".") for part in relative.parts) and path.is_file():
            if relative in sources:
                raise ValueError(f"--collect would overwrite a command report: {relative.as_posix()!r}")
            sources[relative] = checked_source(root, path)
    check_source_sizes(root, sources.values())
    staged = Path(tempfile.mkdtemp(prefix="pe-offload-reports-"))
    size = 0
    for relative, source in sources.items():
        target = staged / relative
        target.parent.mkdir(parents=True, exist_ok=True)
        if target.exists():
            raise ValueError(f"--collect found conflicting report paths: {relative.as_posix()!r}")
        with checked_source(root, source).open("rb") as input_file:
            check_hardlink(root, source, os.fstat(input_file.fileno()))
            with target.open("xb") as output_file:
                shutil.copyfileobj(input_file, output_file)
        size += target.stat().st_size
        check_collect_size(size)
    return staged


def git(root, *args, env=None):
    return subprocess.run(["git", "-C", str(root), *args], env=env, check=True,
                          capture_output=True, encoding="utf-8", errors="replace").stdout.strip()


def checkout_root():
    return Path(git(Path.cwd(), "rev-parse", "--show-toplevel")).resolve()


def gh(*args, timeout=90):
    result = subprocess.run(["gh", *args], check=True, timeout=timeout,
                            capture_output=True, encoding="utf-8", errors="replace")
    return result.stdout


def origin_repo(root):
    fetch = git(root, "remote", "get-url", "--all", "origin")
    push = git(root, "remote", "get-url", "--all", "--push", "origin")
    for repo in UNTRACKED_GUARD_ROOTS:
        allowed = {f"https://github.com/{repo}.git", f"https://github.com/{repo}",
                   f"git@github.com:{repo}.git", f"ssh://git@github.com/{repo}.git"}
        if fetch in allowed and push in allowed:
            return repo
    raise ValueError(f"offload requires one origin and push URL for the same repository: {', '.join(UNTRACKED_GUARD_ROOTS)}")


def blocked_untracked(roots, omitted_paths, cwd):
    prefix = "" if not cwd or cwd == "." else cwd.strip("/") + "/"
    blocked = []
    for path in omitted_paths:
        normalized = path.replace("\\", "/")
        if normalized.startswith(roots) or (prefix and normalized.startswith(prefix)):
            blocked.append(normalized)
    return blocked


def snapshot(root, repo, request, allow_untracked=False):
    # Keep the index (including its stat cache), working tree and stash untouched.
    with tempfile.TemporaryDirectory(prefix="pe-offload-") as scratch:
        index = Path(scratch) / "index"
        shutil.copy(root / git(root, "rev-parse", "--git-path", "index"), index)
        env = {**os.environ, "GIT_INDEX_FILE": str(index)}
        git(root, "add", "-u", env=env)
        omitted = git(root, "ls-files", "--others", "--exclude-standard", env=env)
        # Both workflows use this path, so the snapshot runs the exact script that sent it.
        blob = git(root, "hash-object", "-w", "--no-filters", str(Path(__file__).resolve()))
        git(root, "update-index", "--add", "--cacheinfo", f"100644,{blob},{RUNNER_SCRIPT}", env=env)
        tree = git(root, "write-tree", env=env)
    omitted_paths = [line for line in omitted.splitlines() if line.strip()]
    if omitted_paths:
        guarded = blocked_untracked(UNTRACKED_GUARD_ROOTS[repo], omitted_paths, request.get("cwd", "."))
        if guarded and not allow_untracked:
            listing = "\n".join(guarded)
            raise ValueError(
                "omitted untracked source/test files (run `git add -N <file>` to include them, "
                f"or pass --allow-untracked to skip):\n{listing}"
            )
        print(f"place: omitted untracked files (git add -N <file> to include it)\n{omitted}",
              file=sys.stderr, flush=True)
    return git(root, "commit-tree", tree, "-p", "HEAD", "-m", json.dumps(request))


def find_passing_receipt(root, repo, tree_sha, needs, cwd, argv, collect):
    reports_root = root / REPORTS
    if collect or not reports_root.is_dir():
        return None
    candidates = sorted(reports_root.glob("*/.run.json"), key=lambda p: p.stat().st_mtime, reverse=True)
    for receipt_file in candidates:
        try:
            data = json.loads(receipt_file.read_text(encoding="utf-8"))
        except (OSError, ValueError):
            continue
        if (data.get("exit_code") == 0
                and data.get("job_conclusion", "success") == "success"
                and data.get("repo") == repo
                and data.get("tree_sha") == tree_sha
                and data.get("needs") == needs
                and data.get("cwd") == cwd
                and data.get("argv") == argv
                and data.get("collect", []) == collect):
            return receipt_file.parent, data
    return None


def push(root, refspec):
    git(root, "push", "--no-follow-tags", "-q", "origin", refspec)


def runs(repo, branch, workflow=False, **filters):
    query = urlencode(dict(branch=branch, per_page=100, **filters))
    # Repository-wide lookup also works before a new workflow has been registered.
    rows = ".workflow_runs[]"
    if workflow:
        rows += f' | select(.path == "{WORKFLOW}")'
    return gh("api", "--paginate", f"repos/{repo}/actions/runs?{query}",
              "--jq", rows + " | [.id,.status,.html_url,.created_at] | @tsv")


def wait_for_run(repo, branch, commit):
    deadline = time.monotonic() + 10 * 60
    run_id = None
    completed = False
    filters = dict(workflow=True, head_sha=commit, event="push")
    try:
        while time.monotonic() < deadline:
            rows = runs(repo, branch, **filters).splitlines()
            if rows:
                current, status, url, created = rows[0].split("\t")
                if run_id is None:
                    run_id = current
                    print(f"place: {url}", file=sys.stderr)
                    deadline = time.monotonic() + 110 * 60
                if status == "completed":
                    completed = True
                    return current, url, created
            time.sleep(10)
        raise TimeoutError(f"timed out waiting for {branch}")
    finally:
        if not completed:
            try:
                if run_id is None:
                    rows = runs(repo, branch, **filters).splitlines()
                    if rows:
                        current, status, *_ = rows[0].split("\t")
                        if status != "completed":
                            run_id = current
                    else:
                        print(f"place: no run found to cancel for {branch}", file=sys.stderr)
                if run_id:
                    gh("run", "cancel", run_id, "--repo", repo)
            except (OSError, subprocess.SubprocessError) as error:
                print(f"place: could not cancel {run_id or branch}: {error}", file=sys.stderr)


def read_result(repo, run_id, url, created, needs, runner, reports, metadata=None):
    endpoint = f"repos/{repo}/actions/runs/{run_id}"
    jobs = json.loads(gh("api", f"{endpoint}/jobs"))["jobs"]
    job = next((job for job in jobs if job["name"] == needs), None)
    runner_name = (job or {}).get("runner_name") or ""
    if not runner_name.startswith("blacksmith-"):
        raise ValueError(f"{url} expected a Blacksmith runner, got {runner_name!r}")
    queue_seconds = (dt.datetime.fromisoformat(job["started_at"]) - dt.datetime.fromisoformat(created)).total_seconds()
    print(f"place: runner {runner_name} ({runner}), queued {queue_seconds:g}s", file=sys.stderr)
    log = gh("run", "view", run_id, "--repo", repo, "--log")
    code, output = None, []
    for line in log.splitlines():
        columns = line.split("\t", 2)
        if len(columns) != 3 or columns[0] != needs or columns[1] != "Run offloaded command":
            continue
        message = columns[2].partition(" ")[2]
        if message.startswith(EXIT_MARK):
            code = int(message[len(EXIT_MARK):])
        else:
            output.append(message)
    print("\n".join(output) if output else log)
    if code is None:
        raise ValueError(f"the command in {url} did not report an exit code")
    reports.mkdir(parents=True, exist_ok=True)
    artifacts = gh("api", f"{endpoint}/artifacts", "--jq", ".artifacts[].name").splitlines()
    if ARTIFACT in artifacts:
        gh("run", "download", run_id, "--repo", repo, "--name", ARTIFACT, "--dir", str(reports), timeout=600)
    receipt = dict(url=url, runner_label=runner, runner_name=runner_name, queue_seconds=queue_seconds,
                   exit_code=code, job_conclusion=job["conclusion"])
    if metadata:
        receipt.update(metadata)
    (reports / ".run.json").write_text(json.dumps(receipt, indent=2) + "\n", encoding="utf-8")
    print(f"place: exit {code}, results in {reports}", file=sys.stderr)
    if code == 0 and job["conclusion"] != "success":
        raise ValueError(f"the command in {url} exited 0, but the offload job failed")
    return code


def offload(needs, runner, command, collect, allow_untracked=False, force=False):
    try:
        root = checkout_root()
        repo = origin_repo(root)
        collect_sources(root, collect)
        cwd = Path.cwd().resolve().relative_to(root).as_posix()
        command = list(command)
        if command[0].lower().endswith(".exe") and Path(command[0]).name == command[0]:
            command[0] = command[0][:-4]
        request = dict(needs=needs, cwd=cwd, argv=command, collect=collect)
        commit = snapshot(root, repo, request, allow_untracked=allow_untracked)
        if not git(root, "ls-tree", commit, "--", WORKFLOW):
            raise ValueError(f"the snapshot has no {WORKFLOW}")
        tree_sha = git(root, "rev-parse", f"{commit}^{{tree}}")
        if not force:
            cached = find_passing_receipt(root, repo, tree_sha, needs, cwd, command, collect)
            if cached is not None:
                receipt_dir, receipt = cached
                print(
                    f"place: reusing passing receipt {receipt.get('url', '')} "
                    f"(tree {tree_sha[:12]}, {receipt_dir}; pass --force to rerun)",
                    file=sys.stderr,
                )
                return 0
        offload_id = uuid.uuid4().hex
        ref = PREFIX + offload_id
        print(f"place: publishing checkout snapshot to {repo} at offload/{offload_id}", file=sys.stderr)
        metadata = dict(repo=repo, ref=ref, commit=commit, tree_sha=tree_sha, **request)
        try:
            push(root, f"{commit}:{ref}")
            run_id, url, created = wait_for_run(repo, f"offload/{offload_id}", commit)
            return read_result(repo, run_id, url, created, needs, runner, root / REPORTS / offload_id, metadata=metadata)
        finally:
            try:
                push(root, f":{ref}")
            except subprocess.CalledProcessError:
                print(f"place: could not delete {ref}; run place.py sweep after two hours", file=sys.stderr)
    except KeyboardInterrupt:
        return 130
    except (OSError, ValueError, TimeoutError, subprocess.SubprocessError) as error:
        print(f"place: {getattr(error, 'stderr', None) or error}", file=sys.stderr)
        return 1


def sweep(plan):
    root = checkout_root()
    repo = origin_repo(root)
    cutoff = dt.datetime.now(dt.timezone.utc) - dt.timedelta(hours=2)
    count = 0
    for entry in git(root, "ls-remote", "--heads", "origin", PREFIX + "*").splitlines():
        sha, ref = entry.split("\t")
        committed = gh("api", f"repos/{repo}/git/commits/{sha}", "--jq", ".committer.date").strip()
        if dt.datetime.fromisoformat(committed) >= cutoff:
            continue
        if any(row.split("\t")[1] != "completed" for row in runs(repo, ref.removeprefix("refs/heads/")).splitlines()):
            continue
        if git(root, "ls-remote", "--heads", "origin", ref) != entry:
            continue
        print(f"{'Would delete' if plan else 'Deleting'} {ref}")
        if not plan:
            push(root, f":{ref}")
        count += 1
    if not count:
        print("No idle offload branches older than two hours.")


def configure_sdk_feed(root):
    """Replace the desk source on the runner. NuGet reads credentials in the restore step."""
    config = root / "nuget.config"
    tree = ET.parse(config, parser=ET.XMLParser(target=ET.TreeBuilder(insert_comments=True)))
    for source in tree.findall("./packageSources/add"):
        if source.get("key") in ("pe-revit-sdk", SDK_FEED_NAME):
            source.set("key", SDK_FEED_NAME)
            source.set("value", SDK_FEED_URL)
            tree.write(config, encoding="utf-8", xml_declaration=True)
            return
    raise SystemExit("nuget.config is missing the pe-revit-sdk source")


def setup(root):
    configure_sdk_feed(root)
    subprocess.run(["dotnet", "tool", "restore"], check=True, cwd=root)
    subprocess.run(["dotnet", "restore", "Pe.Tools.slnx", "-p:Configuration=Debug.R25"], check=True, cwd=root)
    # The full check's r24 stage (ts/scripts/verify.ts) builds this; restore it while the feed credential is set.
    subprocess.run(["dotnet", "restore", "dotnet/Pe.App/Pe.App.csproj", "-p:Configuration=Debug.R24"], check=True, cwd=root)
    # Every TypeScript command resolves the ignored native catalog projections, build output of C#.
    subprocess.run(["node", "ts/packages/host-contracts/scripts/ops-catalog-hash.ts"], check=True, cwd=root)


def run_command(argv, cwd, env):
    executable = argv[0]
    if os.name == "nt":
        with chdir(cwd):
            executable = shutil.which(executable, path=env["PATH"])
        if executable and Path(executable).suffix.casefold() in (".cmd", ".bat"):
            # Windows starts batch files through cmd.exe, which can reinterpret arguments.
            for arg in argv[1:]:
                if any(char in arg for char in '&|<>^%"\r\n!'):
                    print(f"place: refusing cmd-shim argument with shell metacharacter: {arg!r}",
                          file=sys.stderr, flush=True)
                    return 2
        if executable:
            argv = [str(cwd / executable), *argv[1:]]
    try:
        if executable:
            return subprocess.call(argv, cwd=cwd, env=env)
    except FileNotFoundError:
        pass
    print(f"place: command not found: {argv[0]!r}", file=sys.stderr, flush=True)
    return 127


def execute(root):
    request = json.loads(git(root, "log", "-1", "--format=%B"))
    offload_id = os.environ["GITHUB_REF_NAME"].removeprefix("offload/")
    reports = root / REPORTS / offload_id
    reports.mkdir(parents=True, exist_ok=True)
    env = {**os.environ, "PE_OFFLOAD_DIR": reports.as_posix(),
           "PATH": str(root / "ts" / "node_modules" / ".bin") + os.pathsep + os.environ["PATH"]}
    argv = request["argv"]
    print(f"place: {request['needs']} in {request['cwd']}: {argv!r}", flush=True)
    code = run_command(argv, root / request["cwd"], env)
    collection_failed = False
    try:
        patterns = request.get("collect", [])
        publish = stage_reports(root, reports, patterns) if patterns != [] else reports
    except (OSError, ValueError) as error:
        collection_failed = True
        print(f"place: {error} (command exit {code})", file=sys.stderr, flush=True)
        publish = None
        try:
            publish = stage_reports(root, reports, [])
        except (OSError, ValueError) as report_error:
            print(f"place: could not keep command reports: {report_error}", file=sys.stderr, flush=True)
    if publish is not None:
        with open(os.environ["GITHUB_OUTPUT"], "a", encoding="utf-8") as output:
            print(f"reports={publish.as_posix()}", file=output)
            print(f"collected={str(publish != reports).lower()}", file=output)
    print(f"{EXIT_MARK}{code}", flush=True)
    return code or int(collection_failed)


def selftest_collect_failures(root, outside, built, reports):
    from contextlib import redirect_stderr, redirect_stdout
    from io import StringIO
    from unittest import TestCase
    from unittest.mock import patch

    raises = TestCase().assertRaisesRegex
    for private in (
        ".git-credentials", ".envrc", "app.env", ".yarnrc.yml", "id_ecdsa", "id_dsa",
        "sign.ppk", "sign.p8", "sign.asc", ".pgpass", "kubeconfig", "app.tfvars",
        ".config/gh/hosts.yml", "NuGet.Config.backup", "auth.json", ".docker-ci/config.json",
        ".npmrc", ".pypirc", "sign.pfx", "sign.pem", "sign.key", "sign.p12", "sign.cer", "sign.crt",
        "sign.der", "sign.snk", "sign.pvk",
    ):
        with raises(ValueError, "credentials or signing files"):
            collect_sources(root, [private])

    alias = root / "metadata"
    if os.name == "nt":
        from _winapi import CreateJunction

        CreateJunction(str(root / ".git"), str(alias))
    else:
        alias.symlink_to(root / ".git", target_is_directory=True)
    try:
        with raises(ValueError, "credentials or signing files"):
            collect_sources(root, ["metadata/config"])
    finally:
        if os.name == "nt":
            alias.rmdir()
        else:
            alias.unlink()

    hardlink = root / "hard.msi"
    os.link(outside, hardlink)
    with raises(ValueError, "hardlinked file"):
        collect_sources(root, ["hard.msi"])
    with tempfile.TemporaryDirectory(dir=root.parent) as staging, patch.object(tempfile, "mkdtemp", return_value=staging):
        # Simulate a hardlink appearing after the size and link-count checks.
        with patch.dict(globals(), collect_sources=lambda *_: {Path("hard.msi"): hardlink},
                        check_source_sizes=lambda *_: None):
            with raises(ValueError, "hardlinked file"):
                stage_reports(root, reports, ["hard.msi"])

    def grow_during_copy(_source, target):
        target.write(b"x" * 17)

    with tempfile.TemporaryDirectory(dir=root.parent) as staging, patch.object(tempfile, "mkdtemp", return_value=staging):
        with patch.dict(globals(), COLLECT_LIMIT=16), patch.object(shutil, "copyfileobj", side_effect=grow_during_copy):
            with raises(ValueError, "16-byte limit"):
                stage_reports(root, reports, [built.relative_to(root).as_posix()])
    (root / "result.txt").write_bytes(b"collected")
    with tempfile.TemporaryDirectory(dir=root.parent) as staging, patch.object(tempfile, "mkdtemp", return_value=staging):
        with raises(ValueError, "overwrite a command report"):
            stage_reports(root, reports, ["result.txt"])

    request = dict(needs="windows", cwd=".", argv=["test"], collect=["tracked.txt", "nuget.config"])
    output = root.parent / "github-output"
    with tempfile.TemporaryDirectory(dir=root.parent) as staging, patch.object(tempfile, "mkdtemp", return_value=staging):
        with (patch.dict(globals(), git=lambda *_: json.dumps(request), run_command=lambda *_: 17),
              patch.dict(os.environ, GITHUB_REF_NAME="offload/test", GITHUB_OUTPUT=str(output)),
              redirect_stdout(StringIO()) as stdout, redirect_stderr(StringIO()) as stderr):
            assert execute(root) == 17
        assert "command exit 17" in stderr.getvalue()
        assert f"{EXIT_MARK}17" in stdout.getvalue().splitlines()
        assert f"reports={Path(staging).as_posix()}" in output.read_text("utf-8")
        assert (Path(staging) / "result.txt").read_bytes() == b"result"
        assert not (Path(staging) / ".hidden.txt").exists()
        assert not (Path(staging) / "tracked.txt").exists()

    with (patch.dict(globals(), git=lambda *_: json.dumps(request), run_command=lambda *_: 0),
          patch.dict(os.environ, GITHUB_REF_NAME="offload/test", GITHUB_OUTPUT=str(output)),
          redirect_stdout(StringIO()) as stdout, redirect_stderr(StringIO())):
        assert execute(root) == 1
    assert f"{EXIT_MARK}0" in stdout.getvalue().splitlines()

    large_exit = 0xE0434352 if os.name == "nt" else 17
    missing = "pe-offload-no-such-command"
    cases = [
        ([sys.executable, "-c", f"raise SystemExit({large_exit})"], large_exit, ""),
        ([missing], 127, f"place: command not found: {missing!r}"),
    ]
    if os.name == "nt":
        (root / "exit.cmd").write_text("@exit /b -532462766\n", encoding="ascii")
        cases.append(([r".\exit"], large_exit, ""))
        cases.append(([r".\exit", "a|b"], 2, "place: refusing cmd-shim argument with shell metacharacter: 'a|b'"))
    for argv, expected, diagnostic in cases:
        clean_request = dict(needs="windows", cwd=".", argv=argv)
        with (patch.dict(globals(), git=lambda *_: json.dumps(clean_request)),
              patch.dict(os.environ, GITHUB_REF_NAME="offload/test", GITHUB_OUTPUT=str(output)),
              patch.object(subprocess, "call", wraps=subprocess.call) as spawn,
              redirect_stdout(StringIO()) as stdout, redirect_stderr(StringIO()) as stderr):
            assert execute(root) == expected
        assert f"{EXIT_MARK}{expected}" in stdout.getvalue().splitlines()
        assert stderr.getvalue().strip() == diagnostic
        if expected == 2:
            spawn.assert_not_called()


def selftest():
    from contextlib import chdir, redirect_stderr, redirect_stdout
    from io import StringIO
    from unittest import TestCase
    from unittest.mock import Mock, patch

    # Default placement.toml stays local (opt-in Blacksmith).
    assert decide("suite")[0] is None
    assert decide("suite", "windows")[0] is None
    assert decide("revit-test")[0] is None
    assert decide("suite", here=True) == (None, "--here")
    assert decide("light") == (None, "needs this desk")

    with (patch.object(sys, "platform", "win32"), patch.dict(os.environ, PE_WORKBENCH="Ubuntu"),
          redirect_stdout(StringIO()) as plan, redirect_stderr(StringIO()) as refusal):
        command = ["suite", "--", "pnpm", "test"]
        assert route(command) == (4, None)
        assert route(["--plan", *command]) == (0, None)
        assert plan.getvalue() == refusal.getvalue()
        assert refusal.getvalue().startswith('REFUSE suite: this machine is the Revit desk and "Ubuntu"')
        assert route(["--here", *command]) == (None, command)

    # Explicit Blacksmith runner config routes anywhere/windows remotely while keeping light/revit local.
    configured = {
        "kinds": {"light": "desk", "codegen": "anywhere", "suite": "anywhere", "browser": "anywhere", "revit-test": "revit"},
        "machines": {"anywhere": "blacksmith-16vcpu-ubuntu-2404", "windows": "blacksmith-16vcpu-windows-2025", "revit": ""},
    }
    with patch.object(tomllib, "loads", return_value=configured):
        assert decide("suite") == ("blacksmith-16vcpu-ubuntu-2404", "needs anywhere")
        assert decide("suite", "windows") == ("blacksmith-16vcpu-windows-2025", "needs windows")
        assert decide("revit-test")[0] is None
        assert decide("suite", here=True) == (None, "--here")
        assert decide("light") == (None, "needs this desk")

    with tempfile.TemporaryDirectory(prefix="pe-offload-test-") as scratch:
        root = Path(scratch).resolve() / "checkout"
        root.mkdir()
        with chdir(root):
            git(root, "init", "-q")
            repo = "positive-energy-labs/Pe.Revit.Sdk"
            git(root, "remote", "add", "origin", f"https://github.com/{repo}.git")
            assert checkout_root() == root and origin_repo(root) == repo
            git(root, "remote", "set-url", "--push", "origin", "https://github.com/example/foreign.git")
            with TestCase().assertRaisesRegex(ValueError, "offload requires one origin"):
                origin_repo(root)
            git(root, "config", "--unset", "remote.origin.pushurl")
            git(root, "config", "user.name", "Offload Selftest")
            git(root, "config", "user.email", "offload@example.invalid")
            (root / "tracked.txt").write_text("base", encoding="utf-8")
            git(root, "add", "tracked.txt")
            git(root, "update-ref", "HEAD", git(root, "commit-tree", git(root, "write-tree"), "-m", "base"))
            (root / "tracked.txt").write_text("updated", encoding="utf-8")
            (root / "omitted.txt").write_text("untracked", encoding="utf-8")
            (root / "included.txt").write_text("new tracked file", encoding="utf-8")
            (root / WORKFLOW).parent.mkdir(parents=True)
            (root / WORKFLOW).write_text("name: place\n", encoding="utf-8")
            git(root, "add", "-N", "included.txt", WORKFLOW)
            index = (root / ".git/index").read_bytes()
            with redirect_stderr(StringIO()) as stderr:
                commit = snapshot(root, repo, {})
            assert git(root, "rev-parse", f"{commit}:{RUNNER_SCRIPT}") == git(
                root, "hash-object", "--no-filters", str(Path(__file__).resolve()))
            assert git(root, "ls-tree", "-r", "--name-only", commit).splitlines() == [
                RUNNER_SCRIPT, WORKFLOW, "included.txt", "tracked.txt",
            ]
            assert git(root, "show", f"{commit}:included.txt") == "new tracked file"
            assert git(root, "show", f"{commit}:tracked.txt") == "updated"
            assert (root / ".git/index").read_bytes() == index
            assert stderr.getvalue().splitlines()[1:] == ["omitted.txt"]
            assert "git add -N <file> to include it" in stderr.getvalue()

            # Untracked SDK source fails fast unless --allow-untracked is passed.
            (root / "source").mkdir()
            untracked = root / "source/new.cs"
            untracked.write_text("test", encoding="utf-8")
            with TestCase().assertRaisesRegex(ValueError, "omitted untracked source/test files"):
                snapshot(root, repo, {"cwd": "."})
            with redirect_stderr(StringIO()):
                commit_with_skip = snapshot(root, repo, {"cwd": "."}, allow_untracked=True)
            tree_sha = git(root, "rev-parse", f"{commit_with_skip}^{{tree}}")
            untracked.unlink()

            # Delegated child offloading a suite to Blacksmith does not need --owns-suite.
            with (patch.object(tomllib, "loads", return_value=configured),
                  patch.dict(os.environ, T3CODE_THREAD_ID="thread:delegated-task:child"),
                  patch.dict(globals(), offload=Mock(return_value=0)) as patched,
                  redirect_stderr(StringIO())):
                assert route(["suite", "--", "pnpm", "test"]) == (0, None)
                patched["offload"].assert_called_once()

            # Identical passing (tree_sha, needs, cwd, argv) short-circuits unless --force is passed.
            cached_dir = root / REPORTS / "prior-pass"
            cached_dir.mkdir(parents=True)
            (cached_dir / ".run.json").write_text(json.dumps({
                "url": "https://example.invalid/runs/1",
                "repo": repo,
                "exit_code": 0,
                "tree_sha": tree_sha,
                "needs": "anywhere",
                "cwd": ".",
                "argv": ["echo", "ok"],
                "collect": [],
            }), encoding="utf-8")
            with patch.dict(globals(), push=Mock()) as patched, redirect_stderr(StringIO()) as reuse_err:
                assert offload("anywhere", "blacksmith-test", ["echo", "ok"], []) == 0
                assert "reusing passing receipt" in reuse_err.getvalue()
                patched["push"].assert_not_called()

            outside = root.parent / "outside"
            outside.write_text("outside", encoding="utf-8")
            (root / ".gitignore").write_text("/.artifacts/\n", encoding="utf-8")
            built = root / ".artifacts/packages/product.msi"
            built.parent.mkdir(parents=True)
            built.write_bytes(b"installer")
            reports = root / REPORTS / "test"
            reports.mkdir(parents=True)
            (reports / "result.txt").write_bytes(b"result")
            (reports / ".hidden.txt").write_bytes(b"hidden")
            with tempfile.TemporaryDirectory(dir=root.parent) as staging, patch.object(tempfile, "mkdtemp", return_value=staging):
                publish = stage_reports(root, reports, [".artifacts/packages/*.msi", "**/product.msi"])
                assert (publish / built.relative_to(root)).read_bytes() == b"installer"
                assert (publish / "result.txt").read_bytes() == b"result"
                assert not (publish / ".hidden.txt").exists()
            for pattern, reason in [(str(outside), "checkout-relative"), ("build/../*.msi", "checkout-relative"),
                                    ("./nuget.config", "credentials"), ("signing/*.pfx", "signing")]:
                with redirect_stderr(StringIO()) as refusal, patch.dict(globals(), push=Mock()) as patched:
                    assert offload("windows", "blacksmith-test", ["echo", "test"], [pattern]) == 1
                    assert reason in refusal.getvalue()
                    patched["push"].assert_not_called()
            with patch.dict(globals(), COLLECT_LIMIT=8), redirect_stderr(StringIO()) as refusal:
                assert offload("windows", "blacksmith-test", ["echo", "test"], [".artifacts/**/*.msi"]) == 1
                assert "8-byte limit" in refusal.getvalue()
            try:
                (root / "outside.msi").symlink_to(outside)
            except OSError as error:
                if getattr(error, "winerror", None) != 1314:
                    raise
                # The runner may lack Windows symlink privileges.
                with patch.object(Path, "resolve", return_value=outside):
                    with TestCase().assertRaisesRegex(ValueError, "outside the checkout"):
                        collect_sources(root, ["outside.msi"])
            else:
                with TestCase().assertRaisesRegex(ValueError, "outside the checkout"):
                    collect_sources(root, ["outside.msi"])
            selftest_collect_failures(root, outside, built, reports)

        for name in ("GitHub Actions 2", ""):
            job = dict(name="windows", runner_name=name, started_at="2026-12-03T00:00:00Z")
            fake_gh = Mock(return_value=json.dumps({"jobs": [job]}))
            with patch.dict(globals(), gh=fake_gh):
                try:
                    read_result(repo, "1", "test run", job["started_at"], "windows", "blacksmith-test", root)
                except ValueError as error:
                    assert "expected a Blacksmith runner" in str(error)
                else:
                    raise AssertionError("accepted a non-Blacksmith runner")
            fake_gh.assert_called_once_with("api", f"repos/{repo}/actions/runs/1/jobs")

    for error in (subprocess.CalledProcessError(1, "gh"), subprocess.TimeoutExpired("gh", 90)):
        fake_runs = Mock(side_effect=["1\tin_progress\ttest run\tcreated", error])
        cancel = Mock()
        with patch.dict(globals(), runs=fake_runs, gh=cancel), patch.object(time, "sleep"), redirect_stderr(StringIO()):
            try:
                wait_for_run(repo, "offload/test", "test-commit")
            except type(error) as raised:
                assert raised is error
            else:
                raise AssertionError("the poll error was lost")
        cancel.assert_called_once_with("run", "cancel", "1", "--repo", repo)
    print("ok")


if __name__ == "__main__":
    verb = sys.argv[1] if len(sys.argv) > 1 else ""
    if verb == "setup":
        sys.exit(setup(checkout_root()))
    if verb == "sdk-feed":
        sys.exit(configure_sdk_feed(checkout_root()))
    if verb == "exec":
        sys.exit(execute(checkout_root()))
    if sys.argv[1:] in (["sweep"], ["sweep", "--plan"]):
        sys.exit(sweep("--plan" in sys.argv))
    if verb == "selftest":
        sys.exit(selftest())
    print(__doc__)
    sys.exit(2)
