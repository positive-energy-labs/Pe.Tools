"""Inspect and prepare a Pe.Tools development checkout across Windows, Linux, WSL, and macOS."""
import argparse
import base64
from dataclasses import dataclass, field
import hashlib
import json
import ntpath
import os
from pathlib import Path
import platform
import re
import shlex
import shutil
import signal
import subprocess
import sys
import tempfile
import tomllib
import urllib.error
import urllib.parse
import urllib.request
import xml.etree.ElementTree as ET

ROOT = Path(__file__).resolve().parent.parent
WORKSPACE_INSTALL = ("pnpm", "install", "--frozen-lockfile", "--prefer-offline")
FEED = "https://nuget.pkg.github.com/positive-energy-labs/index.json"
FEED_NAME = "PeRevitSdkGitHub"
SDK_GITHUB_REPO = "positive-energy-labs/Pe.Revit.Sdk"
CREDENTIAL_ENV = f"NuGetPackageSourceCredentials_{FEED_NAME}"
AUTH_HINT = (
    "Run `gh auth refresh -s read:packages`, set "
    f"`{CREDENTIAL_ENV}`, or set `PE_SDK_FEED` to a local SDK feed."
)
BROWSER = ROOT / "ts/packages/browser/node_modules/playwright-core"
USERNS_RESTRICT_KEY = "kernel.apparmor_restrict_unprivileged_userns"
USERNS_RESTRICT = Path("/proc/sys/kernel/apparmor_restrict_unprivileged_userns")
WSL_WINDOWS_FS = {"9p", "drvfs", "ntfs", "ntfs3", "fuseblk"}

WINDOWS_INVENTORY = r"""
$years = @(Get-ChildItem 'HKLM:\SOFTWARE\Autodesk\Revit' -ErrorAction SilentlyContinue |
    ForEach-Object { if ($_.PSChildName -match '20\d{2}') { $Matches[0] } } | Sort-Object -Unique)
$certs = @(Get-ChildItem Cert:\CurrentUser\My -CodeSigningCert |
    Where-Object { $_.HasPrivateKey -and $_.NotAfter -gt (Get-Date) })
[pscustomobject]@{revit=$years; signing=$certs.Count} | ConvertTo-Json -Compress
"""


@dataclass(frozen=True)
class SdkSource:
    kind: str  # "local" | "github" | "cache" | "missing"
    detail: str
    feed: str = ""
    login: str = ""
    token: str = field(default="", repr=False)
    error: str = ""


def resolve_command(args):
    """Wrap Windows batch shims (.cmd/.bat) via cmd.exe without using shell=True on arbitrary strings."""
    if os.name != "nt" or not args:
        return list(args)
    resolved = shutil.which(args[0])
    if resolved and Path(resolved).suffix.lower() in {".cmd", ".bat"}:
        return ["cmd.exe", "/d", "/c", resolved, *args[1:]]
    return list(args)


def run_command(*args, cwd=ROOT, env=None, pass_sigterm=False):
    try:
        with subprocess.Popen(resolve_command(args), cwd=cwd, env=env) as child:
            stopped = []
            if pass_sigterm:
                signal.signal(signal.SIGTERM, lambda *_: (stopped.append(True), child.terminate()))
            code = child.wait()
            return 143 if stopped else code  # `dotnet msbuild` exits 0 when SIGTERM stops it
    except FileNotFoundError:
        print(f"Missing executable: {args[0]}", file=sys.stderr)
        return 127


QUIET = getattr(subprocess, "CREATE_NO_WINDOW", 0)


def probe(*args, timeout=15, cwd=ROOT, env=None):
    try:
        # Never let a read-only doctor probe silently download tools through a mise shim.
        probe_env = {**os.environ, "MISE_AUTO_INSTALL": "0", **(env or {})}
        return subprocess.run(
            resolve_command(args),
            cwd=cwd,
            env=probe_env,
            capture_output=True,
            encoding="utf-8",
            errors="replace",
            timeout=timeout,
            creationflags=QUIET,
        )
    except (OSError, subprocess.TimeoutExpired):
        return subprocess.CompletedProcess(args, 127, "", "")


def platform_name():
    name = platform.system()
    if name == "Linux" and (
        "microsoft" in platform.release().lower() or "WSL_DISTRO_NAME" in os.environ
    ):
        return "WSL"
    return "macOS" if name == "Darwin" else name


def powershell(script):
    encoded = base64.b64encode(script.encode("utf-16-le")).decode("ascii")
    return ["powershell.exe", "-NoProfile", "-NonInteractive", "-EncodedCommand", encoded]


def filesystem(path):
    if os.name == "nt":
        anchor = path.anchor.replace("'", "''")
        result = probe(*powershell(f"[IO.DriveInfo]::new('{anchor}').DriveFormat"))
    elif platform_name() == "macOS":
        result = probe("stat", "-f", "%T", str(path))
    else:
        result = probe("findmnt", "-T", str(path), "-no", "FSTYPE")
    return result.stdout.strip() or "unknown"


def is_wsl_windows_fs(system, path, fs):
    if system != "WSL":
        return False
    posix = path.as_posix()
    return posix == "/mnt" or posix.startswith("/mnt/") or fs.lower() in WSL_WINDOWS_FS


def global_json():
    return json.loads((ROOT / "global.json").read_text(encoding="utf-8"))


def sdk_pin():
    return global_json()["msbuild-sdks"]["Pe.Revit.Sdk"]


def dotnet_sdk_major_minor():
    version = global_json()["sdk"]["version"]
    parts = version.split(".")
    return ".".join(parts[:2])


def nuget_cache():
    return Path(os.environ.get("NUGET_PACKAGES", Path.home() / ".nuget/packages")).expanduser()


def sdk_model():
    return nuget_cache() / "pe.revit.sdk" / sdk_pin().lower() / "models/DocFenceContract.tla"


def sdk_npm_tarball_destination():
    return ROOT / ".artifacts" / "sdk" / "pe-revit-client.tgz"


def lockfile_npm_client_spec(lockfile=None):
    path = Path(lockfile) if lockfile is not None else ROOT / "ts" / "pnpm-lock.yaml"
    if not path.is_file():
        return None, None
    text = path.read_text(encoding="utf-8")
    match = re.search(
        r"^[ \t]*'@positive-energy/revit-client@file:\.\./\.artifacts/sdk/pe-revit-client\.tgz':[ \t]*\r?\n"
        r"((?:[ \t]+.*\r?\n)*)",
        text,
        re.M,
    )
    if not match:
        return None, None
    block = match.group(1)
    integrity = re.search(r"integrity:\s*(sha(?:256|384|512)-[A-Za-z0-9+/=]+)", block)
    version = re.search(r"^\s+version:\s*([^\s'\"#]+)", block, re.M)
    return (integrity.group(1) if integrity else None), (version.group(1) if version else None)


def verify_sri(data, expected_sri):
    algo, _, _ = expected_sri.partition("-")
    if algo not in ("sha256", "sha384", "sha512"):
        return False, f"unsupported SRI algorithm: {expected_sri}"
    digest = base64.b64encode(hashlib.new(algo, data).digest()).decode("ascii")
    actual = f"{algo}-{digest}"
    return actual == expected_sri, actual


def locate_local_npm_tarball(feed_dir, pin):
    manifest_path = feed_dir / "feed-manifest.json"
    if manifest_path.is_file():
        try:
            manifest = json.loads(manifest_path.read_text(encoding="utf-8"))
            if manifest.get("version") == pin:
                for artifact in manifest.get("artifacts", []):
                    if artifact.get("kind") == "npm" and artifact.get("relativePath"):
                        candidate = (feed_dir / artifact["relativePath"]).resolve()
                        if candidate.is_file():
                            return candidate
        except (OSError, json.JSONDecodeError):
            pass
    direct = feed_dir / "npm" / f"pe-revit-client-{pin}.tgz"
    return direct if direct.is_file() else None


def local_feed_npm_sha256(feed_dir, pin):
    manifest_path = feed_dir / "feed-manifest.json"
    if not manifest_path.is_file():
        return None
    try:
        manifest = json.loads(manifest_path.read_text(encoding="utf-8"))
        if manifest.get("version") == pin:
            for artifact in manifest.get("artifacts", []):
                if artifact.get("kind") == "npm" and artifact.get("sha256"):
                    return str(artifact["sha256"]).strip().lower()
    except (OSError, json.JSONDecodeError):
        pass
    return None


def locate_cached_nuget_npm_tarball(pin):
    pkg_dir = nuget_cache() / "pe.revit.sdk" / pin.lower()
    for rel in (f"npm/pe-revit-client-{pin}.tgz", f"clients/pe-revit-client-{pin}.tgz"):
        candidate = pkg_dir / rel
        if candidate.is_file():
            return candidate
    return None


def github_release_token(source=None):
    token = (
        os.environ.get("GH_TOKEN", "").strip()
        or os.environ.get("GITHUB_TOKEN", "").strip()
    )
    if token:
        return token
    if source and source.token:
        return source.token
    _, env_token = parse_nuget_env_credential(os.environ.get(CREDENTIAL_ENV, ""))
    if env_token:
        return env_token
    return probe("gh", "auth", "token", "--hostname", "github.com").stdout.strip()


def fetch_url_bytes(url, token="", accept="application/json, application/octet-stream"):
    headers = {"Accept": accept, "User-Agent": "Pe.Tools-workstation"}
    request = urllib.request.Request(url, headers=headers)
    if token:
        request.add_header("Authorization", f"Bearer {token}")
    with urllib.request.urlopen(request, timeout=30) as response:
        return response.read()


def download_npm_client_from_github_release(pin, source=None):
    token = github_release_token(source)
    explicit_url = os.environ.get("PE_SDK_NPM_TARBALL_URL", "").strip()
    if explicit_url:
        try:
            return fetch_url_bytes(explicit_url, token, accept="application/octet-stream"), f"PE_SDK_NPM_TARBALL_URL ({explicit_url})"
        except (urllib.error.URLError, OSError) as error:
            return None, f"failed downloading PE_SDK_NPM_TARBALL_URL ({explicit_url}): {error}"

    repo = os.environ.get("PE_SDK_GITHUB_REPO", SDK_GITHUB_REPO).strip() or SDK_GITHUB_REPO
    asset_name = f"pe-revit-client-{pin}.tgz"
    errors = []
    for tag in (f"v{pin}", pin):
        release_url = f"https://api.github.com/repos/{repo}/releases/tags/{urllib.parse.quote(tag, safe='')}"
        try:
            release = json.loads(
                fetch_url_bytes(release_url, token, accept="application/vnd.github+json").decode("utf-8")
            )
        except (urllib.error.URLError, OSError, ValueError) as error:
            errors.append(f"{repo}@{tag}: {error}")
            continue
        assets = release.get("assets") or []
        match = next((item for item in assets if item.get("name") == asset_name), None)
        if not match or not match.get("url"):
            errors.append(f"{repo}@{tag}: asset {asset_name} not found in release")
            continue
        try:
            asset_bytes = fetch_url_bytes(match["url"], token, accept="application/octet-stream")
            return asset_bytes, f"GitHub Release {repo}@{tag} ({asset_name})"
        except (urllib.error.URLError, OSError) as error:
            errors.append(f"{repo}@{tag} ({asset_name}): {error}")
    hint = "" if token else " (set GH_TOKEN or GITHUB_TOKEN for private repos)"
    return None, ("; ".join(errors) or f"release asset {asset_name} not found in {repo}") + hint


def stage_npm_client(source=None, *, lockfile=None, verify_lockfile=True):
    pin = sdk_pin()
    dest = sdk_npm_tarball_destination()
    expected_sri, lock_version = lockfile_npm_client_spec(lockfile) if verify_lockfile else (None, None)
    if verify_lockfile and lock_version and lock_version != pin:
        print(
            f"SDK version mismatch: global.json pins {pin} but ts/pnpm-lock.yaml locks @positive-energy/revit-client@{lock_version}.",
            file=sys.stderr,
        )
        return 1

    if dest.is_file() and expected_sri:
        ok, _ = verify_sri(dest.read_bytes(), expected_sri)
        if ok:
            return 0

    src_bytes = None
    origin = ""
    explicit_feed = os.environ.get("PE_SDK_FEED", "").strip()
    local_feed_dir = None
    if source is not None and source.kind == "local" and source.feed:
        local_feed_dir = Path(source.feed)
    elif explicit_feed:
        feed_dir = (ROOT / Path(explicit_feed).expanduser()).resolve()
        if not feed_dir.is_dir():
            print(f"PE_SDK_FEED points to a missing directory: {feed_dir}", file=sys.stderr)
            return 1
        local_feed_dir = feed_dir
    else:
        default_local = Path.home() / "source/feeds/pe-revit-sdk"
        if locate_local_npm_tarball(default_local, pin) is not None:
            local_feed_dir = default_local

    if local_feed_dir is not None:
        tarball = locate_local_npm_tarball(local_feed_dir, pin)
        if tarball is None:
            print(
                f"Missing npm tarball for pinned SDK {pin} under {local_feed_dir}/npm/.",
                file=sys.stderr,
            )
            return 1
        src_bytes = tarball.read_bytes()
        origin = str(tarball)
        expected_sha256 = local_feed_npm_sha256(local_feed_dir, pin)
        if expected_sha256:
            actual_sha256 = hashlib.sha256(src_bytes).hexdigest()
            if actual_sha256 != expected_sha256:
                print(
                    f"Tarball SHA-256 mismatch for {tarball}: expected {expected_sha256} (feed-manifest.json), got {actual_sha256}.",
                    file=sys.stderr,
                )
                return 1
    else:
        cached = locate_cached_nuget_npm_tarball(pin)
        if cached is not None:
            src_bytes = cached.read_bytes()
            origin = str(cached)
        else:
            src_bytes, detail = download_npm_client_from_github_release(pin, source)
            origin = detail
            if src_bytes is None:
                print(
                    f"Cannot stage @positive-energy/revit-client@{pin} tarball: {detail}. "
                    "Set PE_SDK_FEED, mirror ~/source/feeds/pe-revit-sdk, or attach pe-revit-client-<version>.tgz to the SDK GitHub Release.",
                    file=sys.stderr,
                )
                return 1

    if expected_sri:
        ok, actual_sri = verify_sri(src_bytes, expected_sri)
        if not ok:
            actual_sha256 = hashlib.sha256(src_bytes).hexdigest()
            print(
                f"Tarball integrity mismatch for {origin} against ts/pnpm-lock.yaml: "
                f"expected {expected_sri}, got {actual_sri} (sha256={actual_sha256}).",
                file=sys.stderr,
            )
            return 1

    dest.parent.mkdir(parents=True, exist_ok=True)
    if not dest.is_file() or dest.read_bytes() != src_bytes:
        with tempfile.TemporaryDirectory(dir=dest.parent) as temp:
            staged = Path(temp) / dest.name
            staged.write_bytes(src_bytes)
            os.replace(staged, dest)
    return 0


def local_feed_has_pin(feed_dir, pin):
    if not feed_dir.is_dir():
        return False
    manifest_path = feed_dir / "feed-manifest.json"
    if manifest_path.is_file():
        try:
            manifest = json.loads(manifest_path.read_text(encoding="utf-8"))
            if manifest.get("version") == pin:
                return True
        except (OSError, json.JSONDecodeError):
            pass
    if (feed_dir / pin).is_dir():
        return True
    target = f"pe.revit.sdk.{pin.lower()}.nupkg"
    for entry in feed_dir.iterdir():
        if entry.is_file() and entry.name.lower() == target:
            return True
    return False


def parse_nuget_env_credential(raw):
    if not raw:
        return None, None
    fields = {}
    for pair in raw.split(";"):
        if "=" in pair:
            key, value = pair.split("=", 1)
            fields[key.strip().lower()] = value.strip()
    login = fields.get("username", "")
    token = fields.get("password", "")
    return (login, token) if (login and token) else (None, None)


def grants_package_read(scopes):
    # GitHub's write:packages includes read; a token listing only the write scope still reads the feed.
    return bool(re.search(r"\b(?:read|write):packages\b", scopes))


def gh_credential():
    # The active account's token and the scopes GitHub reports for it. `gh auth status --active`
    # would also do, but distro packages ship gh older than that flag (Ubuntu 24.04: 2.45).
    token = probe("gh", "auth", "token", "--hostname", "github.com").stdout.strip()
    if not token:
        return None, None, "GitHub CLI is not authenticated. Run `gh auth login`."
    headers = probe("gh", "api", "--hostname", "github.com", "--include", "--method", "HEAD", "user")
    if headers.returncode:
        return None, None, "GitHub rejected the stored sign-in or is unreachable. Run `gh auth login`, or check the network."
    scopes = re.search(r"^x-oauth-scopes:[ \t]*([^\r\n]+)", headers.stdout, re.I | re.M)
    if not scopes or not grants_package_read(scopes[1]):
        return None, None, AUTH_HINT
    login = probe("gh", "api", "--hostname", "github.com", "user", "--jq", ".login").stdout.strip()
    return login or None, token, "" if login else "Could not read the authenticated GitHub login."


def resolve_sdk_source():
    pin = sdk_pin()
    explicit_feed = os.environ.get("PE_SDK_FEED", "").strip()
    if explicit_feed:
        feed_dir = (ROOT / Path(explicit_feed).expanduser()).resolve()
        if feed_dir.is_dir():
            return SdkSource(kind="local", feed=str(feed_dir), detail=f"local feed ({feed_dir})")
        return SdkSource(
            kind="missing",
            detail=f"PE_SDK_FEED does not exist: {feed_dir}",
            error=f"PE_SDK_FEED points to a missing directory: {feed_dir}",
        )

    default_local = Path.home() / "source/feeds/pe-revit-sdk"
    if local_feed_has_pin(default_local, pin):
        return SdkSource(
            kind="local",
            feed=str(default_local),
            detail=f"local feed ({default_local}, has {pin})",
        )

    env_login, env_token = parse_nuget_env_credential(os.environ.get(CREDENTIAL_ENV, ""))
    if env_login and env_token:
        return SdkSource(
            kind="github",
            feed=FEED,
            login=env_login,
            token=env_token,
            detail=f"GitHub Packages via {CREDENTIAL_ENV}",
        )

    login, token, gh_error = gh_credential()
    if login and token:
        return SdkSource(
            kind="github",
            feed=FEED,
            login=login,
            token=token,
            detail="GitHub Packages via gh auth (read:packages)",
        )

    if sdk_model().is_file():
        hint = gh_error or AUTH_HINT
        return SdkSource(
            kind="cache",
            detail=f"warm NuGet cache ({pin}); next SDK bump needs auth — {hint}",
        )

    return SdkSource(kind="missing", detail=gh_error or AUTH_HINT, error=gh_error or AUTH_HINT)


def feed_status(login, token):
    request = urllib.request.Request(FEED)
    if login and token:
        value = base64.b64encode(f"{login}:{token}".encode()).decode()
        request.add_header("Authorization", "Basic " + value)
    try:
        with urllib.request.urlopen(request, timeout=8) as response:
            return response.status
    except urllib.error.HTTPError as error:
        return error.code
    except OSError:
        return 0


def parse_versions(text):
    return list(dict.fromkeys(re.findall(r"\d+(?:\.\d+)+", text)))


def version_matches(versions, expected):
    return any(v == expected or v.startswith(expected + ".") for v in versions)


# Git for Windows before 2.54.0 followed NTFS junctions in `git worktree remove` and emptied their
# targets; a worktree's ts/node_modules entries are junctions into pnpm's shared store, so one remove
# emptied packages every checkout uses (2026-12-03: 130). Fixed by git-for-windows/git#6151, shipped in
# 2.54.0 (build-extra ReleaseNotes.md). tools/test_clean.py pins it on Windows. Elsewhere there are no junctions.
WINDOWS_GIT_FLOOR = (2, 54, 0)


def check_windows_git(version_out):
    found = re.search(r"(\d+)\.(\d+)\.(\d+)", version_out)
    floor = ".".join(map(str, WINDOWS_GIT_FLOOR))
    if not found:
        return False, f"missing (need {floor}+)"
    version = tuple(map(int, found.groups()))
    detail = version_out.strip().removeprefix("git version ")
    if version >= WINDOWS_GIT_FLOOR:
        return True, f"{detail} (floor {floor})"
    return False, (
        f"{detail}: below {floor}, `git worktree remove` follows node_modules junctions and empties "
        "the shared pnpm store; update with `winget upgrade Git.Git`"
    )


def check_dotnet(wanted, sdk_out, runtime_out, required_sdk):
    sdks = parse_versions(sdk_out)
    runtimes = parse_versions(runtime_out)
    combined = list(dict.fromkeys([*sdks, *runtimes]))
    sdk_ok = version_matches(sdks, required_sdk)
    others_ok = all(
        version_matches(sdks if expected == required_sdk else combined, expected)
        for expected in wanted
    )
    summary_parts = []
    if sdks:
        summary_parts.append("SDKs: " + ", ".join(sdks[:4]))
    if runtimes:
        major_minors = list(dict.fromkeys(".".join(v.split(".")[:2]) for v in runtimes))
        summary_parts.append("runtimes: " + ", ".join(major_minors[:6]))
    detail = f"{'; '.join(summary_parts) or 'missing'} (pin {', '.join(wanted)})"
    return (sdk_ok and others_ok), detail


def wanted_versions(pin):
    """A mise.toml pin as the version prefixes a probe must report."""
    return [pin.removeprefix("temurin-")] if isinstance(pin, str) else list(pin)


# Per-clone wiring: git config and the skills link that a clone or worktree needs and git does not carry.
# This is the one owner; `setup` applies it, `doctor` reports it, and `.agents/skills/check.py` verifies it.
@dataclass(frozen=True)
class Wiring:
    check: str
    state: str  # "ok" | "fixed" | "missing" | "conflict"
    detail: str


def git_text(root, *args):
    result = subprocess.run(["git", *args], cwd=root, capture_output=True, text=True)
    return result.stdout.strip() if result.returncode == 0 else ""


def wire_git_hooks(root, fix):
    # Hooks come from the main checkout, so a worktree cut from an older branch still runs today's hooks.
    common = git_text(root, "rev-parse", "--path-format=absolute", "--git-common-dir")
    if not common:
        return Wiring("Git hooks", "missing", f"{root} is not a git checkout")
    hooks = os.path.dirname(common).replace("\\", "/") + "/tools/git-hooks"
    if fix:
        subprocess.run(["git", "config", "--local", "--unset-all", "merge.regen.driver"], cwd=root)
    current = git_text(root, "config", "--local", "--get", "core.hooksPath")
    if current == hooks:
        return Wiring("Git hooks", "ok", f"core.hooksPath = {hooks}")
    said = f"was {current or 'unset'}"
    if not fix:
        return Wiring("Git hooks", "missing", f"core.hooksPath {said}; want {hooks} (run `mise run setup`)")
    subprocess.run(["git", "config", "--local", "core.hooksPath", hooks], cwd=root, check=True)
    return Wiring("Git hooks", "fixed", f"set core.hooksPath = {hooks} ({said})")


def ensure_hook_modes(root, windows=os.name == "nt"):
    # A checkout that lost mode bits (WSL, zip extract) makes git skip hooks silently.
    if windows:
        return
    hooks = Path(root) / "tools" / "git-hooks"
    if not hooks.is_dir():
        return
    for hook in hooks.iterdir():
        if hook.is_file() and hook.stat().st_mode & 0o111 != 0o111:
            hook.chmod(hook.stat().st_mode | 0o111)


def hide_artifacts_from_search(root, windows=os.name == "nt"):
    # Best effort: stop Windows Search indexing build/sandbox output. No admin needed; never fatal.
    if not windows:
        return
    artifacts = Path(root) / ".artifacts"
    try:
        artifacts.mkdir(exist_ok=True)
        subprocess.run(["attrib.exe", "+I", str(artifacts)], check=False, capture_output=True)
    except OSError as error:
        print(f"Setup: .artifacts index opt-out skipped: {error}", file=sys.stderr)


def is_link(path):
    return os.path.islink(path) or os.path.isjunction(path)


def wire_skills_link(root, fix):
    link, target = Path(root) / ".claude" / "skills", Path(root) / ".agents" / "skills"
    shown = ".claude/skills -> .agents/skills"
    if is_link(link):
        if os.path.realpath(link) == os.path.realpath(target):
            return Wiring("Skills link", "ok", shown)
        # Never replace a link someone pointed elsewhere; say so and let them decide.
        return Wiring("Skills link", "conflict", f"{link} points to {os.readlink(link)}, not {target}; remove it and rerun setup")
    if link.exists():
        return Wiring("Skills link", "conflict", f"{link} is a real directory, not a link; remove it and rerun setup")
    if not fix:
        return Wiring("Skills link", "missing", f"{link} does not exist (run `mise run setup`)")
    link.parent.mkdir(exist_ok=True)
    if os.name == "nt":
        # A junction needs no Developer Mode or elevation, which a Windows symlink does.
        subprocess.run(["cmd", "/d", "/c", "mklink", "/J", str(link), str(target)], check=True, stdout=subprocess.DEVNULL)
    else:
        link.symlink_to(Path("..") / ".agents" / "skills", target_is_directory=True)
    return Wiring("Skills link", "fixed", f"created {shown}")


def clone_wiring(root=ROOT, fix=False):
    return [wire_git_hooks(root, fix), wire_skills_link(root, fix)]


# Saved-PATH check (Windows). A plain shell resolves tools through the Machine `Path`, then the User `Path`,
# from the registry; mise's shims sit on the User `Path`, so any system copy on the Machine `Path` wins there
# even when doctor's own probes (inside a mise task) pass. The decision is pure over its inputs so it is
# tested on any OS; `read_saved_path` alone touches the registry.
SAVED_PATH_TOOLS = {
    "node": ("--version",),
    "pnpm": ("--version",),
    "python": ("--version",),
    "java": ("-version",),
    "dotnet": ("--list-sdks",),
}
DEFAULT_PATHEXT = ".COM;.EXE;.BAT;.CMD"


@dataclass(frozen=True)
class PathLookup:
    is_dir: object  # (path) -> bool
    is_file: object  # (path) -> bool
    run: object  # (exe, args) -> combined output, or None when it fails to run


def split_path(value):
    return [entry.strip().strip('"') for entry in (value or "").split(";") if entry.strip().strip('"')]


def path_winner(entries, tool, pathext, lookup):
    """First file a plain Windows shell runs for `tool`: each directory in order, each PATHEXT in order."""
    for entry in entries:
        if not lookup.is_dir(entry):
            continue  # a dead entry: the shell skips it too
        for ext in pathext:
            candidate = ntpath.join(entry, tool + ext.lower())
            if lookup.is_file(candidate):
                return candidate
    return None


def under(path, folder):
    path, folder = ntpath.normcase(ntpath.normpath(path)), ntpath.normcase(ntpath.normpath(folder))
    return path == folder or path.startswith(folder.rstrip("\\") + "\\")


def saved_path_rows(machine_path, user_path, pins, lookup, mise_dir, required_sdk, pathext=DEFAULT_PATHEXT):
    """Rows saying which binary a plain shell runs for each pinned tool, and whether it meets the pin."""
    entries = split_path(machine_path) + split_path(user_path)
    extensions = [ext for ext in pathext.split(";") if ext]
    shims = ntpath.join(mise_dir, "shims")
    shims_on_path = any(under(entry, shims) for entry in entries)
    rows = []
    for tool, args in SAVED_PATH_TOOLS.items():
        name, wanted = f"PATH {tool}", wanted_versions(pins[tool])
        winner = path_winner(entries, tool, extensions, lookup)
        if winner is None:
            where = "" if shims_on_path else f"; mise's shims ({shims}) are not on it either"
            rows.append((name, "block", f"no {tool} on the saved Machine+User PATH{where}"))
            continue
        if under(winner, mise_dir):
            rows.append((name, "ok", f"mise shim ({winner})"))
            continue
        output = lookup.run(winner, args)
        if tool == "dotnet":
            runtimes = lookup.run(winner, ("--list-runtimes",)) or ""
            satisfied, found = check_dotnet(wanted, output or "", runtimes, required_sdk)
            found = found.removesuffix(f" (pin {', '.join(wanted)})")
        else:
            versions = parse_versions(output or "")
            satisfied = bool(versions) and all(version_matches(versions, w) for w in wanted)
            found = ", ".join(versions[:4]) or "no version"
        if output is None:
            satisfied, found = False, "does not run"
        beats = "beats mise's shim" if shims_on_path else "runs; mise's shims are not on the saved PATH"
        verdict = "satisfies" if satisfied else "does not satisfy"
        rows.append((
            name,
            "warn" if satisfied else "block",
            f"{winner} {beats}: {found}, {verdict} pin {', '.join(wanted)}",
        ))
    return rows


def read_saved_path():
    """The Machine and User `Path` values a newly started Windows shell composes, expanded."""
    import winreg

    def value(hive, key):
        try:
            with winreg.OpenKey(hive, key) as handle:
                raw, kind = winreg.QueryValueEx(handle, "Path")
        except OSError:
            return ""
        return winreg.ExpandEnvironmentStrings(raw) if kind == winreg.REG_EXPAND_SZ else raw

    machine = value(winreg.HKEY_LOCAL_MACHINE, r"SYSTEM\CurrentControlSet\Control\Session Manager\Environment")
    return machine, value(winreg.HKEY_CURRENT_USER, "Environment")


def mise_data_dir():
    configured = os.environ.get("MISE_DATA_DIR")
    return configured or ntpath.join(os.environ.get("LOCALAPPDATA", ""), "mise")


def run_winner(exe, args):
    # Probe from ts like the in-task rows: the root has no package.json, so pnpm there obeys a parent's pin.
    result = probe(exe, *args, cwd=ROOT / "ts")
    return result.stdout + result.stderr if result.returncode == 0 else None


def windows_saved_path_rows(pins):
    machine, user = read_saved_path()
    lookup = PathLookup(is_dir=os.path.isdir, is_file=os.path.isfile, run=run_winner)
    pathext = os.environ.get("PATHEXT", DEFAULT_PATHEXT)
    return saved_path_rows(machine, user, pins, lookup, mise_data_dir(), dotnet_sdk_major_minor(), pathext)


def chromium_launches():
    if not BROWSER.is_dir():
        return False
    return (
        probe(
            "node",
            "-e",
            # Sandbox on, as the product launches it: Playwright's default (off) passes on a Linux
            # whose AppArmor blocks the sandbox, where the product's browser cannot start.
            "const {chromium}=require('./'); chromium.launch({executablePath:chromium.executablePath(),chromiumSandbox:true})"
            ".then(b=>b.close()).catch(()=>process.exit(1))",
            cwd=BROWSER,
        ).returncode
        == 0
    )


def chromium_deps_hint():
    """On Linux, the root commands that let Chromium start with its sandbox, as the product launches it."""
    if platform.system() != "Linux" or not BROWSER.is_dir():
        return ""
    # The real node, not a mise shim: root has no mise config, so a shim would find no version.
    node = probe("node", "-p", "process.execPath", cwd=ROOT / "ts").stdout.strip() or "node"
    hints = [f"system libraries: sudo {shlex.join([node, str(BROWSER / 'cli.js')])} install-deps chromium"]
    if USERNS_RESTRICT.is_file() and USERNS_RESTRICT.read_text().strip() == "1":
        # Ubuntu 24.04+ AppArmor blocks the user namespaces Chrome's sandbox needs; CI lifts it too.
        hints.append(f"sandbox: echo {USERNS_RESTRICT_KEY}=0 | sudo tee /etc/sysctl.d/60-pe-chrome-sandbox.conf && sudo sysctl --system")
    return "; ".join(hints)


def display_row(env=os.environ, which=shutil.which):
    """Browser tests open visible windows; a Linux machine with no display runs them under Xvfb."""
    if env.get("DISPLAY") or env.get("WAYLAND_DISPLAY"):
        return "ok", "present"
    if which("xvfb-run"):
        return "ok", "none; verify runs itself under xvfb-run"
    return "warn", "none and no xvfb-run, so browser tests fail: sudo apt-get install -y xvfb"


def git_identity_row():
    missing = [key for key in ("user.name", "user.email") if not probe("git", "config", key).stdout.strip()]
    if not missing:
        return "ok", "author name and email set"
    return "warn", "commits refuse without " + " and ".join(missing) + ": " + "; ".join(
        f'git config --global {key} "..."' for key in missing
    )


def write_scratch_nuget_config(destination, feed_key=None, feed_url=None, source_config=ROOT / "nuget.config"):
    tree = ET.parse(source_config)
    sources = tree.find("packageSources")
    for existing in list(sources.findall("add")):
        if existing.get("key") in {"pe-revit-sdk", FEED_NAME}:
            sources.remove(existing)
    if feed_key and feed_url:
        ET.SubElement(sources, "add", key=feed_key, value=feed_url)
    tree.write(destination, encoding="utf-8", xml_declaration=True)


def sdk_restore_environment(source):
    # Kept, because a Host or Revit that outlives this command restores with it again later. It holds no credential.
    folder = ROOT / ".artifacts" / "nuget" / source.kind
    folder.mkdir(parents=True, exist_ok=True)
    config = folder / f"nuget-{hashlib.sha256(source.feed.encode()).hexdigest()[:16]}.config"
    env = {**os.environ, "MSBUILDDISABLENODEREUSE": "1", "RestoreConfigFile": str(config)}
    feed = {"local": ("pe-revit-sdk", source.feed), "github": (FEED_NAME, source.feed)}.get(source.kind, ())
    with tempfile.TemporaryDirectory(dir=folder) as temp:
        new = Path(temp) / config.name
        write_scratch_nuget_config(new, *feed)
        if not config.is_file() or config.read_bytes() != new.read_bytes():
            os.replace(new, config)  # whole or not at all, since another command may read it now
    if source.kind == "github":
        env[CREDENTIAL_ENV] = f"Username={source.login};Password={source.token};ValidAuthenticationTypes=Basic"
    return config, env


def seed_sdk(config, env):
    if sdk_model().is_file():
        return 0
    # The MSBuild SDK resolver reads the checkout nuget.config even when project
    # restore receives --configfile. Seed the global package cache first.
    bootstrap = config.with_name("sdk.csproj")
    bootstrap.write_text(
        '<Project Sdk="Microsoft.NET.Sdk">\n'
        '  <PropertyGroup><TargetFramework>net10.0</TargetFramework></PropertyGroup>\n'
        f'  <ItemGroup><PackageDownload Include="Pe.Revit.Sdk" Version="[{sdk_pin()}]" /></ItemGroup>\n'
        "</Project>\n",
        encoding="utf-8",
    )
    return run_command(
        "dotnet", "restore", str(bootstrap), "--configfile", str(config),
        "-p:EnableWindowsTargeting=false", env=env,
    )


def takes_build_lane(command):
    """Only a build. Anything that may start Revit, a drive too, would block every build and stay pinned to the lane's CPUs."""
    if Path(command[0]).stem.lower() != "dotnet":
        return False
    if "pe-revit" not in command:
        return not is_dotnet_tool_restore(command)
    verb = next((a for a in command[command.index("pe-revit") + 1:] if a != "--"), "")
    return verb == "test" and "--project" in command and not any("Revit.Tests" in a for a in command)


def is_dotnet_tool_restore(command):
    return (
        len(command) >= 3
        and Path(command[0]).stem.lower() == "dotnet"
        and command[1:3] == ["tool", "restore"]
    )


def with_sdk_source(command):
    source = resolve_sdk_source()
    if source.kind == "missing":
        print(f"Private NuGet restore unavailable. {source.error}", file=sys.stderr)
        return 1
    print(f"NuGet SDK source: {source.detail}", flush=True)
    if takes_build_lane(command):
        sys.path.insert(0, str(ROOT / ".agents/skills/execute"))
        from reservation import take_lane
        take_lane("build", command)
    config, env = sdk_restore_environment(source)
    run_args = list(command)
    if is_dotnet_tool_restore(run_args) and "--configfile" not in run_args:
        run_args.extend(["--configfile", str(config)])
    return seed_sdk(config, env) or run_command(*run_args, cwd=Path.cwd(), env=env, pass_sigterm=True)


def windows_inventory():
    sdk_doc = probe("dotnet", "tool", "run", "pe-revit", "--", "doctor", "--json")
    if sdk_doc.returncode == 0 and sdk_doc.stdout.strip():
        try:
            data = json.loads(sdk_doc.stdout)
            if isinstance(data, dict) and ("revitInstalls" in data or "codeSigningCertCount" in data):
                years = sorted({
                    str(item.get("majorYear") or item.get("year"))
                    for item in (data.get("revitInstalls") or [])
                    if isinstance(item, dict) and (item.get("majorYear") or item.get("year"))
                })
                signing = int(data.get("codeSigningCertCount") or len(data.get("codeSigningCerts") or []))
                return {"revit": years, "signing": signing}
        except (ValueError, TypeError):
            pass
    inventory_res = probe(*powershell(WINDOWS_INVENTORY))
    if inventory_res.returncode == 0 and inventory_res.stdout.strip():
        try:
            return json.loads(inventory_res.stdout)
        except ValueError:
            pass
    return None


def probe_failure_detail(result, wanted):
    combined = (result.stderr or "") + "\n" + (result.stdout or "")
    if "not trusted" in combined.lower():
        return f"untrusted mise.toml — run `mise trust` (pin {', '.join(wanted)})"
    if result.returncode == 127:
        return f"missing (pin {', '.join(wanted)})"
    first_line = next((line.strip() for line in combined.splitlines() if line.strip()), f"exit {result.returncode}")
    return f"error: {first_line[:90]} (pin {', '.join(wanted)})"


def doctor(as_json=False):
    rows = []

    def row(name, state, detail):
        rows.append(dict(check=name, state=state, detail=detail))

    system, fs = platform_name(), filesystem(ROOT)
    row("Platform", "ok", system)
    wsl_ntfs = is_wsl_windows_fs(system, ROOT, fs)
    row(
        "Filesystem",
        "warn" if wsl_ntfs or fs == "unknown" else "ok",
        fs + (" (move the checkout onto the WSL Linux filesystem)" if wsl_ntfs else ""),
    )

    pins = tomllib.loads((ROOT / "mise.toml").read_text(encoding="utf-8"))["tools"]
    for tool, cmd in {
        "node": ("node", "--version"),
        "pnpm": ("pnpm", "--version"),
        "java": ("java", "-version"),
        "python": (sys.executable, "--version"),
    }.items():
        # Probe from ts: the root has no package.json, so pnpm there obeys a pin in a parent folder.
        result = probe(*cmd, cwd=ROOT / "ts")
        wanted = wanted_versions(pins[tool])
        if result.returncode != 0:
            row(tool, "block", probe_failure_detail(result, wanted))
            continue
        versions = parse_versions(result.stdout + result.stderr)
        matched = all(version_matches(versions, expected) for expected in wanted)
        row(
            tool,
            "ok" if matched else "block",
            f"{', '.join(versions[:6]) or 'missing'} (pin {', '.join(wanted)})",
        )

    wanted_dotnet = wanted_versions(pins["dotnet"])
    sdks_res = probe("dotnet", "--list-sdks")
    runtimes_res = probe("dotnet", "--list-runtimes")
    if sdks_res.returncode != 0:
        row("dotnet", "block", probe_failure_detail(sdks_res, wanted_dotnet))
    else:
        dotnet_ok, dotnet_detail = check_dotnet(
            wanted_dotnet,
            sdks_res.stdout + sdks_res.stderr,
            runtimes_res.stdout + runtimes_res.stderr if runtimes_res.returncode == 0 else "",
            dotnet_sdk_major_minor(),
        )
        row("dotnet", "ok" if dotnet_ok else "block", dotnet_detail)

    if system == "Windows":
        for name, state, detail in windows_saved_path_rows(pins):
            row(name, state, detail)

    for wired in clone_wiring():
        row(wired.check, "ok" if wired.state == "ok" else "warn", wired.detail)

    source = resolve_sdk_source()
    source_state = "block" if source.kind == "missing" else "warn" if source.kind == "cache" else "ok"
    row("SDK source", source_state, source.detail)
    if source.kind == "github":
        status = feed_status(source.login, source.token)
        row(
            "NuGet SDK feed",
            "ok" if status == 200 else "block",
            f"HTTP {status}" if status else "unreachable",
        )

    row("Git identity", *git_identity_row())
    if chromium_launches():
        row("Chromium", "ok", "Playwright launch check")
    else:
        deps = chromium_deps_hint()
        row("Chromium", "warn", f"does not launch with its sandbox; as root, {deps}" if deps else "does not launch")
    if platform.system() == "Linux":
        row("Display", *display_row())
    model = sdk_model()
    row(
        "TLA+ SDK module",
        "ok" if model.is_file() else "warn",
        f"{model.parent.parent.name}/{model.name}",
    )

    if system == "Windows":
        git_res = probe("git", "--version")
        git_ok, git_detail = check_windows_git(git_res.stdout if git_res.returncode == 0 else "")
        row("git", "ok" if git_ok else "block", git_detail)
        inventory = windows_inventory()
        if inventory is not None:
            years = inventory.get("revit") or []
            signing = inventory.get("signing", 0)
            row("Revit years", "ok" if years else "info", ", ".join(years) or "none installed (portable-only)")
            row(
                "Signing certs",
                "ok" if signing else "info",
                f"{signing} current code-signing identities with a private key",
            )

    if as_json:
        print(json.dumps(rows, indent=2))
    else:
        print(f"{'CHECK':<20} {'STATE':<6} DETAIL")
        for item in rows:
            print("{check:<20} {state:<6} {detail}".format(**item))
    return int(any(item["state"] == "block" for item in rows))


def setup():
    def run(*args, cwd=ROOT, env=None):
        print(f"Setup: {' '.join(args[:4])}", flush=True)
        return run_command(*args, cwd=cwd, env=env)

    for wired in clone_wiring(fix=True):
        if wired.state != "ok":
            print(f"Setup: {wired.check}: {wired.detail}", flush=True)

    ensure_hook_modes(ROOT)
    hide_artifacts_from_search(ROOT)

    source = resolve_sdk_source()
    failed = stage_npm_client(source)
    failed |= run(*WORKSPACE_INSTALL, cwd=ROOT / "ts")
    if BROWSER.is_dir() and not chromium_launches():
        failed |= run("node", str(BROWSER / "cli.js"), "install", "chromium")
    elif not BROWSER.is_dir():
        print("Setup: Chromium skipped because Playwright is not installed.")
    else:
        print("Setup: Chromium already launches.")

    if source.kind == "missing":
        print(f"Setup: private NuGet restore skipped. {source.error}", file=sys.stderr)
        failed = 1
    else:
        config, env = sdk_restore_environment(source)
        restore_sdk = seed_sdk(config, env)
        failed |= restore_sdk
        failed |= run("dotnet", "tool", "restore", "--configfile", str(config), env=env)
        if not restore_sdk:
            failed |= run(
                "dotnet",
                "restore",
                "Pe.Tools.slnx",
                "--configfile",
                str(config),
                "-p:Configuration=Debug.R25",
                env=env,
            )
            # Restore the configurations that workspace verification and Host tests build after setup.
            failed |= run(
                "dotnet",
                "restore",
                "dotnet/Pe.App/Pe.App.csproj",
                "--configfile",
                str(config),
                "-p:Configuration=Debug.R24",
                env=env,
            )
            failed |= run(
                "dotnet",
                "restore",
                "dotnet/Pe.Space.Runner/Pe.Space.Runner.csproj",
                "--configfile",
                str(config),
                "-p:Configuration=Release",
                env=env,
            )

    if not failed:
        # Projects the native catalog every TypeScript check resolves, and packs the plugin bundle host tests load.
        failed |= run("pnpm", "--filter", "@pe/host", "build", cwd=ROOT / "ts")

    model = sdk_model()
    if model.is_file() and "MODULE DocFenceContract" in model.read_text(encoding="utf-8"):
        print(f"Setup: verified TLA+ module from pinned SDK {model.parent.parent.name}.")
    else:
        print("Setup: TLA+ module missing or invalid. Restore the pinned SDK package.", file=sys.stderr)
        failed = 1
    return doctor() | int(bool(failed))


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__)
    actions = parser.add_subparsers(dest="action", required=True)
    actions.add_parser("doctor").add_argument("--json", action="store_true", help="emit doctor results as JSON")
    actions.add_parser("setup")
    stage_npm = actions.add_parser(
        "stage-npm-client",
        help="stage @positive-energy/revit-client tarball (PE_SDK_FEED -> ~/source/feeds/pe-revit-sdk -> GitHub Release asset)",
    )
    stage_npm.add_argument(
        "--skip-lockfile-check",
        action="store_true",
        help="skip ts/pnpm-lock.yaml integrity check (for bumping SDK version before updating pnpm-lock.yaml)",
    )
    sdk_source = actions.add_parser("with-sdk-source", help="run a command with the pinned SDK's NuGet source")
    sdk_source.add_argument("command", nargs=argparse.REMAINDER)
    args = parser.parse_args(argv)
    if args.action == "doctor":
        return doctor(args.json)
    if args.action == "setup":
        return setup()
    if args.action == "stage-npm-client":
        return stage_npm_client(verify_lockfile=not args.skip_lockfile_check)
    command = args.command[1:] if args.command[:1] == ["--"] else args.command
    if not command:
        sdk_source.error("a command is required")
    return with_sdk_source(command)


if __name__ == "__main__":
    sys.exit(main())
