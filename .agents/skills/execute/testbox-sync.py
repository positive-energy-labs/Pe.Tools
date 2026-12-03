"""Sync uncommitted Pe.Tools changes to a dedicated, warmed Host Testbox."""

import argparse
import fcntl
import re
import shlex
import shutil
import subprocess
from pathlib import Path


WORKSPACE = "/home/runner/_work/Pe.Tools/Pe.Tools"


def git_binary():
    if re.match(r"^/mnt/[a-z]/", str(Path.cwd())):
        # Windows Git reads the NTFS worktree without the cost of a WSL filesystem scan.
        installed = Path("/mnt/c/Program Files/Git/cmd/git.exe")
        if git := shutil.which("git.exe"):
            return git
        if installed.is_file():
            return str(installed)
    return "git"


def file_list(paths):
    return b"".join(path + b"\0" for path in sorted(paths))


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("box_id")
    parser.add_argument("host", help="SSH hostname from the Testbox status")
    parser.add_argument("port", type=int, help="SSH port reported by the Run Testbox job step")
    parser.add_argument("command", nargs=argparse.REMAINDER)
    args = parser.parse_args()
    if not re.fullmatch(r"tbx_[a-zA-Z0-9]+", args.box_id):
        parser.error("expected a Testbox ID")
    if not re.fullmatch(r"blacksmith-[a-z0-9-]+\.vm\.blacksmith\.sh", args.host):
        parser.error("expected a Blacksmith Testbox hostname")
    if not 1 <= args.port <= 65535:
        parser.error("expected a valid SSH port")

    key = Path.home() / ".blacksmith/testboxes" / args.box_id / "id_ed25519"
    if not key.is_file():
        parser.error("warm the box with the Blacksmith CLI on this machine first")
    git = git_binary()
    if subprocess.check_output([git, "rev-parse", "--show-prefix"]).strip():
        parser.error("run from the Pe.Tools checkout root")
    head = subprocess.check_output([git, "rev-parse", "HEAD"], text=True).strip()
    if not re.fullmatch(r"[0-9a-f]{40}", head):
        parser.error("could not resolve the checkout commit")

    state = Path(".artifacts/testbox-sync") / args.box_id
    state.mkdir(parents=True, exist_ok=True)
    ssh = ["ssh", "-p", str(args.port), "-i", str(key), "-o", "IdentitiesOnly=yes", "-o", "BatchMode=yes",
           "-o", "ConnectTimeout=12", "-o", "StrictHostKeyChecking=accept-new", "-o",
           f"UserKnownHostsFile={state.resolve() / 'known-hosts'}"]
    destination = f"runner@{args.host}"
    # Check the remote base inside the rsync session before sending any changes.
    same_head = f'''cd {WORKSPACE} && test "$(git rev-parse HEAD)" = {head}'''
    remote_rsync = f"{same_head} || {{ echo 'Testbox checkout must match local HEAD' >&2; exit 1; }}; exec rsync"
    manifest = state / "paths"
    staged_manifest = state / "paths.next"

    with (state / "lock").open("a") as lock:
        fcntl.flock(lock, fcntl.LOCK_EX)
        tracked = subprocess.check_output([git, "diff", "--name-only", "-z", "--no-renames", "HEAD", "--"])
        untracked = subprocess.check_output([git, "ls-files", "-z", "--others", "--exclude-standard"])
        current = set((tracked + untracked).split(b"\0")) - {b""}
        previous = set(manifest.read_bytes().split(b"\0")) - {b""} if manifest.exists() else set()
        # Reverted paths must be restored on the box. Keep the union until rsync succeeds so
        # a retry can also repair paths transferred before an interrupted connection.
        pending = file_list(current | previous)
        staged_manifest.write_bytes(pending)
        staged_manifest.replace(manifest)
        subprocess.run(
            ["rsync", "-lt", "--checksum", "--from0", "--files-from=-", "--delete-missing-args", "--stats",
             "--rsync-path", remote_rsync, "-e", shlex.join(ssh), "./", f"{destination}:{WORKSPACE}/"],
            input=pending, check=True,
        )
        staged_manifest.write_bytes(file_list(current))
        staged_manifest.replace(manifest)
        command = args.command[1:] if args.command[:1] == ["--"] else args.command
        if command:
            remote = f'''{same_head} && source "$HOME/.pe-tools-testbox-env" && {shlex.join(command)}'''
            return subprocess.call([*ssh, destination, "bash -c " + shlex.quote(remote)])
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
