"""Inspect and prepare a Pe.Tools development checkout."""
import argparse
import base64
import json
import os
from pathlib import Path
import platform
import re
import signal
import subprocess
import sys
import tempfile
import tomllib
import urllib.error
import urllib.request
import xml.etree.ElementTree as ET

ROOT = Path(__file__).resolve().parent.parent
FEED = "https://nuget.pkg.github.com/positive-energy-labs/index.json"
FEED_NAME = "PeRevitSdkGitHub"
AUTH_HINT = "Run gh auth refresh -s read:packages (or supply a classic PAT with that scope)."
SSH_OPTIONS = ["-o", "BatchMode=yes", "-o", "ConnectTimeout=5"]
BROWSER = ROOT / "ts/apps/web/node_modules/playwright-core"


def probe(*args, timeout=15, cwd=ROOT):
    try:
        # Resolve Windows package-manager shims through the shell only for fixed version checks.
        if os.name == "nt" and args == ("pnpm", "--version"):
            args = ("cmd.exe", "/d", "/c", *args)
        if os.name != "nt" and args[0] == "ssh":
            # A timed-out SSH probe may own a ProxyCommand process as well.
            with subprocess.Popen(args, cwd=cwd, stdout=subprocess.PIPE, stderr=subprocess.PIPE,
                                  encoding="utf-8", errors="replace", start_new_session=True) as ssh:
                try:
                    out, err = ssh.communicate(timeout=timeout)
                except subprocess.TimeoutExpired:
                    try:
                        os.killpg(ssh.pid, signal.SIGKILL)
                    except ProcessLookupError:
                        pass
                    raise
                return subprocess.CompletedProcess(args, ssh.returncode, out, err)
        return subprocess.run(args, cwd=cwd, capture_output=True, encoding="utf-8",
                              errors="replace", timeout=timeout)
    except (OSError, subprocess.TimeoutExpired):
        return subprocess.CompletedProcess(args, 127, "", "")


def git(*args):
    return subprocess.check_output(["git", *args], cwd=ROOT, encoding="utf-8")


def platform_name():
    name = platform.system()
    return ("WSL" if name == "Linux" and ("microsoft" in platform.release().lower()
            or "WSL_DISTRO_NAME" in os.environ) else "macOS" if name == "Darwin" else name)


def powershell(script):
    encoded = base64.b64encode(script.encode("utf-16-le")).decode("ascii")
    return ["powershell.exe", "-NoProfile", "-NonInteractive", "-EncodedCommand", encoded]


def filesystem(path):
    if os.name == "nt":
        result = probe(*powershell(
            f"[IO.DriveInfo]::new('{path.anchor.replace(chr(39), chr(39) * 2)}').DriveFormat"))
    elif platform_name() == "macOS":
        result = probe("stat", "-f", "%T", str(path))
    else:
        result = probe("findmnt", "-T", str(path), "-no", "FSTYPE")
    return result.stdout.strip() or "unknown"


def credential():
    status = probe("gh", "auth", "status", "--active", "--hostname", "github.com")
    if status.returncode:
        return None, None, "GitHub login failed. Run gh auth login."
    token = probe("gh", "auth", "token", "--hostname", "github.com").stdout.strip()
    scopes = re.search(r"Token scopes:\s*([^\r\n]+)", status.stdout + status.stderr)
    if not scopes and token:
        # Environment-supplied tokens may omit scopes in auth status.
        headers = probe("gh", "api", "--include", "--method", "HEAD", "user")
        scopes = re.search(r"^x-oauth-scopes:\s*([^\r\n]+)", headers.stdout, re.I | re.M)
    if not token or not scopes or not re.search(r"\bread:packages\b", scopes[1]):
        return None, None, AUTH_HINT
    login = probe("gh", "api", "user", "--jq", ".login").stdout.strip()
    return login or None, token, "" if login else "Could not read the authenticated GitHub login."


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


def sdk_pin():
    return json.loads((ROOT / "global.json").read_text())["msbuild-sdks"]["Pe.Revit.Sdk"]


def sdk_model():
    pin = sdk_pin()
    cache = Path(os.environ.get("NUGET_PACKAGES", Path.home() / ".nuget/packages"))
    return cache / "pe.revit.sdk" / pin / "models/DocFenceContract.tla"


def chromium():
    if not BROWSER.is_dir():
        return False
    return probe("node", "-e",
                 "const {chromium}=require('./'); chromium.launch().then(b=>b.close()).catch(()=>process.exit(1))",
                 cwd=BROWSER).returncode == 0


def ssh_target():
    target = os.environ.get("PE_WIN_SSH", "win")
    if not re.fullmatch(r"[A-Za-z0-9_][A-Za-z0-9_.@-]*", target):
        raise ValueError("PE_WIN_SSH must be an SSH alias or hostname.")
    return target


def ssh_configured(target):
    config = probe("ssh", "-G", target).stdout
    return bool(os.environ.get("PE_WIN_SSH")) or any(
        line.startswith("hostname ") and line != f"hostname {target}" for line in config.splitlines()
    ) or f"Applying options for {target}" in probe("ssh", "-vv", "-G", target).stderr


WINDOWS_ITEMS = r"""
$years = @(Get-ChildItem 'HKLM:\SOFTWARE\Autodesk\Revit' -ErrorAction SilentlyContinue |
    ForEach-Object { if ($_.PSChildName -match '20\d{2}') { $Matches[0] } } | Sort-Object -Unique)
$certs = @(Get-ChildItem Cert:\CurrentUser\My -CodeSigningCert |
    Where-Object { $_.HasPrivateKey -and $_.NotAfter -gt (Get-Date) })
[pscustomobject]@{revit=$years; signing=$certs.Count} | ConvertTo-Json -Compress
"""


def doctor(as_json=False):
    rows = []

    def row(name, state, detail):
        rows.append(dict(check=name, state=state, detail=detail))

    system, fs = platform_name(), filesystem(ROOT)
    row("Platform", "ok", system)
    warning = system == "WSL" and (ROOT.is_relative_to("/mnt") or fs.lower() in {"9p", "drvfs", "ntfs", "ntfs3", "fuseblk"})
    row("Filesystem", "warn" if warning or fs == "unknown" else "ok", fs + (
        " (move the checkout to ~/src on the Linux filesystem)" if warning else ""))
    pins = tomllib.loads((ROOT / "mise.toml").read_text())["tools"]
    for tool, cmd in {
        "node": ("node", "--version"), "pnpm": ("pnpm", "--version"),
        "java": ("java", "-version"), "python": (sys.executable, "--version"),
        "dotnet": ("dotnet", "--list-sdks"),
    }.items():
        result = probe(*cmd)
        versions = list(dict.fromkeys(re.findall(r"\d+(?:\.\d+)+", result.stdout + result.stderr)))
        pin = pins[tool]
        wanted = [pin.removeprefix("temurin-")] if isinstance(pin, str) else pin
        matched = all(any(v == expected or v.startswith(expected + ".") for v in versions) for expected in wanted)
        row(tool, "ok" if matched and not result.returncode else "block",
            f"{', '.join(versions[:6]) or 'missing'} (pin {', '.join(wanted)})")

    login, token, auth_error = credential()
    row("GitHub Packages auth", "block" if auth_error else "ok", auth_error or "logged in with read:packages")
    status = feed_status(login, token)
    row("NuGet SDK feed", "ok" if status == 200 else "block",
        f"HTTP {status}" if status else "unreachable")
    row("Chromium", "ok" if chromium() else "warn", "Playwright launch check")
    model = sdk_model()
    row("TLA+ SDK module", "ok" if model.is_file() else "warn",
        f"{model.parent.parent.name}/{model.name}")

    native_items = None
    target = ssh_target()
    if system == "Windows":
        native_items = probe(*powershell(WINDOWS_ITEMS))
    elif ssh_configured(target):
        native_items = probe("ssh", *SSH_OPTIONS, target, *powershell(WINDOWS_ITEMS))
        row(f"SSH {target}", "warn" if native_items.returncode else "ok",
            "Windows inventory unavailable" if native_items.returncode else "reachable")
    else:
        row(f"SSH {target}", "skip", "alias is absent")
    if native_items and native_items.returncode == 0:
        inventory = json.loads(native_items.stdout)
        row("Revit years", "ok" if inventory["revit"] else "warn",
            ", ".join(inventory["revit"]) or "none in registry")
        row("Signing certificates", "ok" if inventory["signing"] else "warn",
            f'{inventory["signing"]} current code-signing identities with a private key')

    if as_json:
        print(json.dumps(rows, indent=2))
    else:
        print(f"{'CHECK':<23} {'STATE':<6} DETAIL")
        for item in rows:
            print("{check:<23} {state:<6} {detail}".format(**item))
    return int(any(item["state"] == "block" for item in rows))


def setup():
    def run(*args, cwd=ROOT, env=None):
        print(f"Setup: {' '.join(args[:3])}", flush=True)
        try:
            return subprocess.run(args, cwd=cwd, env=env).returncode
        except FileNotFoundError:
            print(f"Missing executable: {args[0]}", file=sys.stderr)
            return 127

    failed = run("mise", "install", "--jobs", "1")
    if not failed:
        pnpm = ("cmd.exe", "/d", "/c", "pnpm") if os.name == "nt" else ("pnpm",)
        failed |= run(*pnpm, "install", "--frozen-lockfile", "--prefer-offline", cwd=ROOT / "ts")
        if BROWSER.is_dir() and not chromium():
            failed |= run("node", str(BROWSER / "cli.js"), "install", "chromium")
        elif not BROWSER.is_dir():
            print("Setup: Chromium skipped because Playwright is missing.")
        else:
            print("Setup: Chromium already launches.")

        login, token, error = credential()
        if error:
            print(f"Setup: private NuGet restores skipped. {error}", file=sys.stderr)
            failed = 1
        else:
            scratch = ROOT / ".artifacts"
            scratch.mkdir(exist_ok=True)
            with tempfile.TemporaryDirectory(dir=scratch) as temp:
                # Pass credentials to NuGet via its source-specific environment variable.
                # The scratch config and all command arguments are credential-free.
                config = Path(temp) / "nuget.config"
                tree = ET.parse(ROOT / "nuget.config")
                sources = tree.find("packageSources")
                sources.remove(sources.find("./add[@key='pe-revit-sdk']"))
                ET.SubElement(sources, "add", key=FEED_NAME, value=FEED)
                tree.write(config, encoding="utf-8", xml_declaration=True)
                env = {**os.environ, f"NuGetPackageSourceCredentials_{FEED_NAME}":
                       f"Username={login};Password={token};ValidAuthenticationTypes=Basic",
                       "RestoreConfigFile": str(config)}
                # The MSBuild SDK resolver consults the checkout config even
                # when project restore gets --configfile. Seed the configured
                # NuGet package cache before evaluating the solution.
                bootstrap = Path(temp) / "sdk.csproj"
                bootstrap.write_text(f"""<Project Sdk="Microsoft.NET.Sdk">
  <PropertyGroup><TargetFramework>net10.0</TargetFramework></PropertyGroup>
  <ItemGroup><PackageDownload Include="Pe.Revit.Sdk" Version="[{sdk_pin()}]" /></ItemGroup>
</Project>
""", encoding="utf-8")
                restore_sdk = run("dotnet", "restore", str(bootstrap), "--configfile", str(config),
                                  "-p:EnableWindowsTargeting=false", env=env)
                failed |= restore_sdk
                failed |= run("dotnet", "tool", "restore", "--configfile", str(config), env=env)
                if not restore_sdk:
                    failed |= run("dotnet", "restore", "Pe.Tools.slnx", "--configfile", str(config),
                                  "-p:Configuration=Debug.R25", env=env)

        model = sdk_model()
        if model.is_file() and "MODULE DocFenceContract" in model.read_text(encoding="utf-8"):
            print(f"Setup: verified TLA+ module from pinned SDK {model.parent.parent.name}.")
        else:
            print("Setup: TLA+ module missing or invalid. Restore the pinned SDK package.", file=sys.stderr)
            failed = 1
    return doctor() | int(bool(failed))


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("action", choices=("doctor", "setup"))
    parser.add_argument("--json", action="store_true", help="emit doctor results as JSON")
    args = parser.parse_args()
    if args.action == "setup" and args.json:
        parser.error("--json applies to doctor")
    sys.exit(setup() if args.action == "setup" else doctor(args.json))
