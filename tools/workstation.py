"""Inspect and prepare a Pe.Tools development checkout across Windows, Linux, WSL, and macOS."""
import argparse
import base64
from contextlib import contextmanager
from dataclasses import dataclass
import json
import os
from pathlib import Path
import platform
import re
import shutil
import subprocess
import sys
import tempfile
import tomllib
import urllib.error
import urllib.request
import xml.etree.ElementTree as ET

ROOT = Path(__file__).resolve().parent.parent
WORKSPACE_INSTALL = ("pnpm", "install", "--frozen-lockfile", "--prefer-offline")
FEED = "https://nuget.pkg.github.com/positive-energy-labs/index.json"
FEED_NAME = "PeRevitSdkGitHub"
CREDENTIAL_ENV = f"NuGetPackageSourceCredentials_{FEED_NAME}"
AUTH_HINT = (
    "Run `gh auth refresh -s read:packages`, set "
    f"`{CREDENTIAL_ENV}`, or set `PE_SDK_FEED` to a local SDK feed."
)
BROWSER = ROOT / "ts/packages/browser/node_modules/playwright-core"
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
    token: str = ""
    error: str = ""


def resolve_command(args):
    """Wrap Windows batch shims (.cmd/.bat) via cmd.exe without using shell=True on arbitrary strings."""
    if os.name != "nt" or not args:
        return list(args)
    resolved = shutil.which(args[0])
    if resolved and Path(resolved).suffix.lower() in {".cmd", ".bat"}:
        return ["cmd.exe", "/d", "/c", resolved, *args[1:]]
    return list(args)


def run_command(*args, cwd=ROOT, env=None):
    try:
        return subprocess.run(resolve_command(args), cwd=cwd, env=env).returncode
    except FileNotFoundError:
        print(f"Missing executable: {args[0]}", file=sys.stderr)
        return 127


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


def local_feed_has_pin(feed_dir, pin):
    if not feed_dir.is_dir():
        return False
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


def gh_credential():
    status = probe("gh", "auth", "status", "--active", "--hostname", "github.com")
    if status.returncode:
        return None, None, "GitHub CLI is not authenticated. Run `gh auth login`."
    token = probe("gh", "auth", "token", "--hostname", "github.com").stdout.strip()
    scopes = re.search(r"Token scopes:\s*([^\r\n]+)", status.stdout + status.stderr)
    if not scopes and token:
        headers = probe("gh", "api", "--include", "--method", "HEAD", "user")
        scopes = re.search(r"^x-oauth-scopes:\s*([^\r\n]+)", headers.stdout, re.I | re.M)
    if not token or not scopes or not re.search(r"\bread:packages\b", scopes[1]):
        return None, None, AUTH_HINT
    login = probe("gh", "api", "user", "--jq", ".login").stdout.strip()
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


def chromium_launches():
    if not BROWSER.is_dir():
        return False
    return (
        probe(
            "node",
            "-e",
            "const {chromium}=require('./'); chromium.launch({executablePath:chromium.executablePath()})"
            ".then(b=>b.close()).catch(()=>process.exit(1))",
            cwd=BROWSER,
        ).returncode
        == 0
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


@contextmanager
def sdk_restore_environment(source):
    scratch = ROOT / ".artifacts"
    scratch.mkdir(exist_ok=True)
    with tempfile.TemporaryDirectory(dir=scratch) as temp:
        config = Path(temp) / "nuget.config"
        env = {**os.environ, "MSBUILDDISABLENODEREUSE": "1", "RestoreConfigFile": str(config)}
        if source.kind == "local":
            write_scratch_nuget_config(config, "pe-revit-sdk", source.feed)
        elif source.kind == "github":
            write_scratch_nuget_config(config, FEED_NAME, source.feed)
            env[CREDENTIAL_ENV] = (
                f"Username={source.login};Password={source.token};ValidAuthenticationTypes=Basic"
            )
        else:
            write_scratch_nuget_config(config)
        yield config, env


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


def with_sdk_source(command):
    source = resolve_sdk_source()
    if source.kind == "missing":
        print(f"Private NuGet restore unavailable. {source.error}", file=sys.stderr)
        return 1
    print(f"NuGet SDK source: {source.detail}", flush=True)
    with sdk_restore_environment(source) as (config, env):
        return seed_sdk(config, env) or run_command(*command, cwd=Path.cwd(), env=env)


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
        pin = pins[tool]
        wanted = [pin.removeprefix("temurin-")] if isinstance(pin, str) else pin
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

    dotnet_pin = pins["dotnet"]
    wanted_dotnet = [dotnet_pin] if isinstance(dotnet_pin, str) else dotnet_pin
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

    row("Chromium", "ok" if chromium_launches() else "warn", "Playwright launch check")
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
        inventory_res = probe(*powershell(WINDOWS_INVENTORY))
        if inventory_res.returncode == 0 and inventory_res.stdout.strip():
            inventory = json.loads(inventory_res.stdout)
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

    failed = run(*WORKSPACE_INSTALL, cwd=ROOT / "ts")
    if BROWSER.is_dir() and not chromium_launches():
        failed |= run("node", str(BROWSER / "cli.js"), "install", "chromium")
    elif not BROWSER.is_dir():
        print("Setup: Chromium skipped because Playwright is not installed.")
    else:
        print("Setup: Chromium already launches.")

    source = resolve_sdk_source()
    if source.kind == "missing":
        print(f"Setup: private NuGet restore skipped. {source.error}", file=sys.stderr)
        failed = 1
    else:
        with sdk_restore_environment(source) as (config, env):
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
    sdk_source = actions.add_parser("with-sdk-source", help="run a command with the pinned SDK's NuGet source")
    sdk_source.add_argument("command", nargs=argparse.REMAINDER)
    args = parser.parse_args(argv)
    if args.action == "doctor":
        return doctor(args.json)
    if args.action == "setup":
        return setup()
    command = args.command[1:] if args.command[:1] == ["--"] else args.command
    if not command:
        sdk_source.error("a command is required")
    return with_sdk_source(command)


if __name__ == "__main__":
    sys.exit(main())
