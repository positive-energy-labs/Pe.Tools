"""Create and inspect sibling worktrees on the canonical checkout's filesystem."""
import argparse
from datetime import datetime, timezone
import json
import os
from pathlib import Path
import re
import subprocess
import time

from workstation import filesystem, git, platform_name, probe


def worktrees():
    output = git("worktree", "list", "--porcelain", "-z")
    return [dict(field.partition(" ")[::2] for field in record.split("\0") if field)
            for record in output.split("\0\0") if record]


def create(name, base, dry_run):
    if not re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9_-]*", name):
        raise ValueError("Use a worktree name with letters, numbers, hyphens or underscores.")
    if os.name == "nt" and probe("wsl.exe", "--list", "--quiet").returncode == 0:
        raise ValueError(f'Use WSL: wsl -d Ubuntu -- bash -lc "cd ~/src/Pe.Tools && mise run wt {name}"')

    common = Path(git("rev-parse", "--path-format=absolute", "--git-common-dir").strip()).resolve()
    root = common.parent
    if common != root / ".git" or not (root / ".git").is_dir():
        raise ValueError("Expected a canonical checkout with its own .git directory.")
    fs = filesystem(root).lower()
    if platform_name() == "WSL" and (root.is_relative_to("/mnt") or fs in {"ntfs", "ntfs3", "drvfs", "9p", "fuseblk"}):
        raise ValueError("Keep the canonical checkout on WSL's Linux filesystem under ~/src.")
    if root.stat().st_dev != root.parent.stat().st_dev:
        raise ValueError("The canonical checkout and its parent are on different filesystems.")

    path = root.with_name(f"{root.name}-{name}")
    metadata = path / ".wt.json"
    existing = next((row for row in worktrees() if Path(row["worktree"]) == path), None)
    if metadata.is_file() and existing and existing.get("branch") == f"refs/heads/{name}":
        previous = json.loads(metadata.read_text(encoding="utf-8"))
        if previous.get("canonical_root") == str(root) and (
            base is None or previous.get("base_sha") == revision(base)
        ):
            print(f"Already exists: {path}")
            return
    if path.exists() or path.is_symlink() or existing:
        raise ValueError(f"Worktree destination already exists or is registered: {path}")

    sha = revision(base or "origin/main")
    print(f"{'Would create' if dry_run else 'Creating'} {path} on {name} from {sha}", flush=True)
    if not dry_run:
        subprocess.run(["git", "-C", str(root), "worktree", "add", "-b", name, str(path), sha], check=True)
        metadata.write_text(json.dumps({
            "canonical_root": str(root), "base_sha": sha,
            "created_at": datetime.now(timezone.utc).isoformat(),
        }, indent=2) + "\n", encoding="utf-8")


def revision(ref):
    return git("rev-parse", "--verify", "--end-of-options", f"{ref}^{{commit}}").strip()


def list_worktrees():
    print(f"{'AGE':>8}  {'STATE':<8}  {'BRANCH':<25}  CHECKOUT")
    for row in worktrees():
        path = Path(row["worktree"])
        marker = path / ".wt.json"
        status = probe("git", "-C", str(path), "status", "--porcelain")
        state = "missing" if not path.is_dir() else "unknown" if status.returncode else "dirty" if status.stdout else "clean"
        age = "?"
        if marker.is_file():
            created = datetime.fromisoformat(json.loads(marker.read_text(encoding="utf-8"))["created_at"])
            age = f"{max(0, int((time.time() - created.timestamp()) / 86400))}d"
        elif path.is_dir():
            # Existing checkouts predate receipts. Give a filesystem estimate.
            stat = (path / ".git").stat()
            age = f"~{max(0, int((time.time() - getattr(stat, 'st_birthtime', stat.st_mtime)) / 86400))}d"
        branch = row.get("branch", row.get("HEAD", "")[:12]).removeprefix("refs/heads/")
        print(f"{age:>8}  {state:<8}  {branch:<25}  {path}")


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("name", nargs="?")
    parser.add_argument("--base")
    parser.add_argument("--dry-run", action="store_true")
    parser.add_argument("--list", action="store_true")
    args = parser.parse_args()
    try:
        if args.list:
            list_worktrees()
        elif args.name:
            create(args.name, args.base, args.dry_run)
        else:
            parser.error("provide a worktree name")
    except (OSError, subprocess.SubprocessError, ValueError) as err:
        parser.exit(1, f"wt: {err}\n")
