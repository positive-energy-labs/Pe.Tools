"""Verify a committed Pe.Tools revision through Windows OpenSSH."""
import argparse
import base64
import json
from pathlib import Path
import subprocess
import sys
import tempfile
import uuid

from workstation import ROOT, SSH_OPTIONS, git, powershell, probe, ssh_target

REMOTE_ROOT = "source/verify/Pe.Tools"
REMOTE_URL = "https://github.com/positive-energy-labs/Pe.Tools.git"
BOOTSTRAP = ROOT / "tools/win_bridge.ps1"


def parse(argv):
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--ref", default="HEAD", help="local commit or ref to verify (default HEAD)")
    parser.add_argument("mode", choices=("build", "test", "revit", "exec"))
    parser.add_argument("args", nargs=argparse.REMAINDER, help="arguments to the selected command")
    options = parser.parse_args(argv[1:] if argv[:1] == ["--"] else argv)
    if options.args[:1] == ["--"]:
        options.args.pop(0)
    if not options.args and options.mode != "build":
        parser.error(f"{options.mode} needs command arguments")
    return options


def bundle(path, sha, cwd=ROOT):
    # Git bundles need a named advertised ref. A unique private ref pins the exact
    # object even when HEAD, a branch, or another invocation moves concurrently.
    ref = f"refs/pe-win/{uuid.uuid4().hex}"
    subprocess.run(["git", "update-ref", ref, sha], cwd=cwd, check=True)
    try:
        subprocess.run(["git", "bundle", "create", str(path), ref], cwd=cwd, check=True)
    finally:
        subprocess.run(["git", "update-ref", "-d", ref, sha], cwd=cwd, check=True)
    return ref


def remote_command(target, request):
    encoded = base64.b64encode(json.dumps(request).encode("utf-8")).decode("ascii")
    command = ["ssh", *SSH_OPTIONS, target, *powershell(
        "$s = [Console]::In.ReadToEnd(); & ([scriptblock]::Create($s)); exit $LASTEXITCODE")]
    return command, f"$payload = '{encoded}'\n" + BOOTSTRAP.read_text(encoding="utf-8")


def invoke_remote(target, request):
    command, script = remote_command(target, request)
    return subprocess.run(command, input=script.encode("utf-8")).returncode


def main(argv):
    options = parse(argv)
    target = ssh_target()
    if probe("ssh", *SSH_OPTIONS, target, *powershell("exit 0"), timeout=8).returncode:
        print(f"Windows SSH is unavailable at {target}. Run mise run doctor and check the Windows SSH setup.",
              file=sys.stderr)
        return 1

    sha = git("rev-parse", "--verify", "--end-of-options", f"{options.ref}^{{commit}}").strip()
    run = uuid.uuid4().hex
    request = dict(id=run, sha=sha, origin=REMOTE_URL, phase="prepare",
                   mode=options.mode, args=options.args)
    remote_dir = f"{REMOTE_ROOT}/.artifacts/win/{run}"
    prepare = invoke_remote(target, request)
    if prepare not in (0, 44):
        return prepare
    if prepare == 44:
        with tempfile.TemporaryDirectory() as temp:
            path = Path(temp) / "input.bundle"
            request["bundleRef"] = bundle(path, sha)
            subprocess.run(["scp", *SSH_OPTIONS, str(path), f"{target}:{remote_dir}/input.bundle"],
                           check=True)

    subprocess.run(["scp", *SSH_OPTIONS, str(ROOT / "tools/win_bridge_runner.py"),
                    f"{target}:{remote_dir}/runner.py"], check=True)
    request["phase"] = "run"
    results = ROOT / ".artifacts/win" / run
    results.mkdir(parents=True)
    print(f"Verifying {sha} via {target}; local results at {results}", flush=True)
    code = invoke_remote(target, request)
    # The remote stages a bounded set of small text results. A remote command
    # failure still produces evidence, so attempt collection before returning it.
    copied = subprocess.run(["scp", *SSH_OPTIONS, f"{target}:{remote_dir}/result.json", str(results)]).returncode
    if not copied:
        receipt = json.loads((results / "result.json").read_text(encoding="utf-8-sig"))
        if receipt.get("logAvailable"):
            copied |= subprocess.run(["scp", *SSH_OPTIONS, f"{target}:{remote_dir}/output.log",
                                      str(results)]).returncode
    return code or copied


if __name__ == "__main__":
    try:
        sys.exit(main(sys.argv[1:]))
    except (OSError, ValueError, subprocess.SubprocessError) as error:
        sys.exit(f"win: {error}")
