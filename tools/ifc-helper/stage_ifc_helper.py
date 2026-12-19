#!/usr/bin/env python3
"""
Stage the self-contained IfcOpenShell helper payload cleanly from checked-in repo sources.

- Installs a relocatable, pinned standalone CPython runtime (python-build-standalone via uv)
  and exact pinned wheels from tools/ifc-helper/requirements.txt directly into <output>/python/.
- Zero reliance on developer venvs, system site-packages, or environment-selected executables.
- Safe owned staging: refuses to delete/overwrite any non-empty directory lacking our
  .pe-ifc-helper-staged ownership marker; builds into an ephemeral sibling staging dir and swaps.
"""
import argparse
import hashlib
import json
import os
import shutil
import subprocess
import sys
import uuid
from pathlib import Path

OWNED_MARKER = ".pe-ifc-helper-staged"

REQUIRED_REPO_FILES = [
    ("tools/ifc-helper/pe_ifc_helper.py", "pe_ifc_helper.py"),
    ("tools/ifc-helper/requirements.txt", "requirements.txt"),
    ("tools/ifc-helper/runtime-pin.json", "runtime-pin.json"),
    ("tools/ifc-helper/README.md", "README.md"),
    ("THIRD-PARTY-NOTICES.md", "THIRD-PARTY-NOTICES.md"),
]


def sha256_file(path: Path) -> str:
    h = hashlib.sha256()
    with path.open("rb") as f:
        while True:
            chunk = f.read(1 << 20)
            if not chunk:
                break
            h.update(chunk)
    return h.hexdigest()


def verify_no_escaping_symlinks(root: Path) -> None:
    resolved_root = root.resolve()
    for dirpath, dirnames, filenames in os.walk(root):
        for name in list(dirnames) + list(filenames):
            p = Path(dirpath) / name
            if p.is_symlink():
                target = p.resolve()
                try:
                    target.relative_to(resolved_root)
                except ValueError as exc:
                    raise RuntimeError(f"Staged runtime contains escaping symlink: {p} -> {target}") from exc


def run_checked(cmd: list[str], env: dict[str, str] | None = None) -> subprocess.CompletedProcess:
    proc = subprocess.run(cmd, capture_output=True, text=True, env=env)
    if proc.returncode != 0:
        raise RuntimeError(
            f"Command failed (exit {proc.returncode}): {' '.join(cmd)}\n"
            f"stdout: {proc.stdout.strip()}\nstderr: {proc.stderr.strip()}"
        )
    return proc


def resolve_uv_binary() -> str:
    found = shutil.which("uv")
    if not found:
        raise RuntimeError("uv is required to stage the pinned self-contained Python runtime.")
    return found


def stage_self_contained_python(
    uv_bin: str,
    python_version: str,
    requirements_path: Path,
    staged_dir: Path,
    target: str,
) -> Path:
    py_install_root = staged_dir / ".uv-py-install"
    py_install_root.mkdir(parents=True, exist_ok=True)
    try:
        if target == "win-x64":
            py_spec = f"cpython-{python_version}-windows-x86_64-none"
        else:
            py_spec = f"cpython-{python_version}"

        run_checked([
            uv_bin, "python", "install", py_spec,
            "--install-dir", str(py_install_root),
            "--no-bin",
            "--no-registry",
            "--python-preference", "only-managed",
        ])

        candidates = [
            p for p in py_install_root.iterdir()
            if p.is_dir() and not p.is_symlink() and p.name.startswith("cpython-")
        ]
        if len(candidates) != 1:
            raise RuntimeError(f"Expected 1 managed CPython directory in {py_install_root}, found {len(candidates)}")

        python_dest = staged_dir / "python"
        if target == "win-x64":
            shutil.copytree(candidates[0], python_dest, symlinks=False, ignore_dangling_symlinks=True)
        else:
            shutil.copytree(candidates[0], python_dest, symlinks=True)
        verify_no_escaping_symlinks(python_dest)

        if target == "win-x64":
            py_exe = python_dest / "python.exe"
            site_packages = python_dest / "Lib" / "site-packages"
            if not py_exe.is_file():
                raise RuntimeError(f"Staged Windows Python missing executable: {py_exe}")
            site_packages.mkdir(parents=True, exist_ok=True)
            # Install exact pinned win_amd64 wheels directly into staged Lib/site-packages.
            run_checked([
                uv_bin, "pip", "install",
                "--target", str(site_packages),
                "--python-platform", "x86_64-pc-windows-msvc",
                "--python-version", "3.12",
                "--only-binary", ":all:",
                "--no-deps",
                "--requirement", str(requirements_path),
            ])
        else:
            py_exe = python_dest / "bin" / "python3"
            if not py_exe.is_file():
                raise RuntimeError(f"Staged POSIX Python missing executable: {py_exe}")
            run_checked([
                uv_bin, "pip", "install",
                "--python", str(py_exe),
                "--break-system-packages",
                "--only-binary", ":all:",
                "--no-deps",
                "--requirement", str(requirements_path),
            ])

        verify_no_escaping_symlinks(python_dest)
        return py_exe
    finally:
        shutil.rmtree(py_install_root, ignore_errors=True)


def verify_clean_runtime(py_exe: Path, helper_script: Path, expected_ios: str, expected_np: str) -> dict:
    clean_env = {
        "PATH": "/usr/bin:/bin" if os.name != "nt" else os.environ.get("SystemRoot", r"C:\Windows") + r"\System32",
        "PYTHONNOUSERSITE": "1",
    }
    proc = run_checked([str(py_exe), "-I", str(helper_script), "--version"], env=clean_env)
    info = json.loads(proc.stdout.strip())
    if info.get("ifcopenshell") != expected_ios:
        raise RuntimeError(f"Expected ifcopenshell {expected_ios}, got {info.get('ifcopenshell')}")
    if info.get("numpy") != expected_np:
        raise RuntimeError(f"Expected numpy {expected_np}, got {info.get('numpy')}")
    return info


def main(argv: list[str]) -> int:
    parser = argparse.ArgumentParser(description="Stage self-contained Pe.Tools ifc-helper payload from repo sources.")
    parser.add_argument("--repo-root", type=str, default=None, help="Repository root (defaults to script ancestor).")
    parser.add_argument("--output", type=str, required=True, help="Owned destination directory for staged payload.")
    parser.add_argument(
        "--target",
        choices=["current", "win-x64"],
        default="current",
        help="Runtime platform to stage ('current' for local host proofs, 'win-x64' for Windows MSI).",
    )
    args = parser.parse_args(argv)

    repo_root = Path(args.repo_root).resolve() if args.repo_root else Path(__file__).resolve().parents[2]
    output_dir = Path(args.output).resolve()

    if output_dir == output_dir.parent:
        sys.stderr.write("stage-ifc-helper: refusing filesystem root as --output.\n")
        return 2

    # Safety guard: NEVER rmtree an arbitrary pre-existing directory that lacks our ownership marker.
    if output_dir.exists():
        if not output_dir.is_dir():
            sys.stderr.write(f"stage-ifc-helper: --output exists and is not a directory: {output_dir}\n")
            return 2
        has_contents = any(output_dir.iterdir())
        if has_contents and not (output_dir / OWNED_MARKER).is_file():
            sys.stderr.write(
                f"stage-ifc-helper: refusing to overwrite non-owned non-empty directory '{output_dir}' "
                f"(missing {OWNED_MARKER}).\n"
            )
            return 2

    missing = [rel for rel, _ in REQUIRED_REPO_FILES if not (repo_root / rel).is_file()]
    if missing:
        sys.stderr.write(f"stage-ifc-helper: missing required repo files: {', '.join(missing)}\n")
        return 2

    pin = json.loads((repo_root / "tools/ifc-helper/runtime-pin.json").read_text(encoding="utf-8"))
    python_version = pin["pythonVersion"]
    expected_ios = pin["ifcOpenShellVersion"]
    expected_np = pin["numpyVersion"]

    output_dir.parent.mkdir(parents=True, exist_ok=True)
    build_dir = output_dir.parent / f".pe-ifc-helper-build-{uuid.uuid4().hex}"
    build_dir.mkdir(parents=True, exist_ok=False)
    try:
        entries = []
        for rel, dest_name in REQUIRED_REPO_FILES:
            src = repo_root / rel
            dst = build_dir / dest_name
            shutil.copy2(src, dst)
            entries.append({
                "file": dest_name,
                "source": rel,
                "bytes": dst.stat().st_size,
                "sha256": sha256_file(dst),
            })

        uv_bin = resolve_uv_binary()
        py_exe = stage_self_contained_python(
            uv_bin,
            python_version,
            repo_root / "tools/ifc-helper/requirements.txt",
            build_dir,
            args.target,
        )

        verified_info = None
        if args.target == "current" or (args.target == "win-x64" and os.name == "nt"):
            verified_info = verify_clean_runtime(py_exe, build_dir / "pe_ifc_helper.py", expected_ios, expected_np)

        py_rel = py_exe.relative_to(build_dir).as_posix()
        manifest = {
            "schemaVersion": 2,
            "payload": "ifc-helper",
            "entry": "pe_ifc_helper.py",
            "target": args.target,
            "runtime": {
                "pythonVersion": python_version,
                "pythonExecutable": py_rel,
                "pythonSha256": sha256_file(py_exe),
                "ifcOpenShellVersion": expected_ios,
                "numpyVersion": expected_np,
                "cleanVerified": verified_info is not None,
            },
            "license": "LGPL-3.0-or-later (IfcOpenShell) / LGPL-2.1-with-exception (OpenCASCADE) / PSF-2.0 (CPython)",
            "processBoundary": "separate-process",
            "files": entries,
        }
        (build_dir / "helper-manifest.json").write_text(json.dumps(manifest, indent=2) + "\n", encoding="utf-8")
        (build_dir / OWNED_MARKER).write_text("pe-ifc-helper-owned-staging\n", encoding="utf-8")

        backup_dir = None
        if output_dir.exists():
            backup_dir = output_dir.parent / f".pe-ifc-helper-prev-{uuid.uuid4().hex}"
            output_dir.rename(backup_dir)
        try:
            build_dir.rename(output_dir)
        except Exception:
            if backup_dir and backup_dir.exists() and not output_dir.exists():
                backup_dir.rename(output_dir)
            raise
        if backup_dir and backup_dir.exists():
            shutil.rmtree(backup_dir, ignore_errors=True)
        return 0
    except Exception as exc:
        sys.stderr.write(f"stage-ifc-helper: {exc}\n")
        shutil.rmtree(build_dir, ignore_errors=True)
        return 1


if __name__ == "__main__":
    raise SystemExit(main(sys.argv[1:]))
