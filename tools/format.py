"""Run formatters with explicit, checkout-contained operands."""
import argparse
import os
from pathlib import Path, PureWindowsPath
import subprocess
import sys


def git(*args):
    return subprocess.check_output(["git", *args], text=True).strip()


def operands(root, cwd, values, allow_directory):
    for value in values:
        windows = PureWindowsPath(value)
        if (not value or value.strip() != value or any(c in value for c in "*?[]{}")
                or any(ord(c) < 32 for c in value) or (windows.root or windows.drive) and not windows.name
                or os.name != "nt" and (windows.drive or "\\" in value)):
            raise ValueError(f"Unsafe formatter operand: {value!r}")
        path = (cwd / value).resolve(strict=True)
        if (path == Path(path.anchor) or Path("/mnt") in (path, *path.parents)
                or not path.is_relative_to(root)):
            raise ValueError(f"Formatter operand is outside the checkout: {value!r}")
        if not (path.is_file() or allow_directory and path.is_dir()):
            raise ValueError(f"Expected a file (directory requires --allow-directory): {value!r}")
        yield str(path)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("formatter", choices=("vp", "oxfmt", "dotnet", "csharpier"))
    parser.add_argument("--allow-directory", action="store_true")
    parser.add_argument("--check", action="store_true")
    parser.add_argument("--staged", action="store_true", help="Format and restage TS files without unstaged edits")
    parser.add_argument("paths", nargs="*")
    args = parser.parse_intermixed_args()
    if args.staged and (args.paths or args.check or args.formatter != "vp"):
        parser.error("--staged requires vp and no operands or --check")
    if not args.paths and not args.staged:
        return 0

    root = Path(git("rev-parse", "--show-toplevel")).resolve()
    cwd = Path.cwd()
    if args.staged:
        def names(*flags):
            data = subprocess.check_output(
                ["git", "-C", str(root), "diff", "--name-only", "-z", *flags, "--", "ts/"])
            return [os.fsdecode(item) for item in data.split(b"\0") if item]

        unstaged = set(names())
        args.paths = [name for name in names("--cached", "--diff-filter=ACMR") if name not in unstaged]
        cwd = root
        if not args.paths:
            return 0

    try:
        files = list(operands(root, cwd, args.paths, args.allow_directory))
    except (OSError, ValueError) as err:
        parser.error(str(err))

    if args.formatter in ("vp", "oxfmt"):
        cwd = root / "ts"
        entry = cwd / "node_modules/vite-plus/bin" / args.formatter
        if not entry.is_file():
            common = Path(git("rev-parse", "--path-format=absolute", "--git-common-dir"))
            entry = common.parent / "ts/node_modules/vite-plus/bin" / args.formatter
        command = ["node", str(entry)]
        if args.formatter == "vp":
            command.append("fmt")
        command.append("--no-error-on-unmatched-pattern")
        if args.check:
            command.append("--check")
    elif args.formatter == "dotnet":
        command = ["dotnet", "format", str(root / "Pe.Tools.slnx")]
        if args.check:
            command.append("--verify-no-changes")
        command.append("--include")
    else:
        command = ["dotnet", "csharpier", "check" if args.check else "format"]

    result = subprocess.run(command + files, cwd=cwd, capture_output=args.staged)
    if args.staged:
        if result.returncode:
            sys.stderr.buffer.write(result.stdout + result.stderr)
        else:
            subprocess.run(["git", "-C", str(root), "--literal-pathspecs", "add", "--", *args.paths], check=True)
    return result.returncode


if __name__ == "__main__":
    sys.exit(main())
