"""Build one VersionedApp for the SDK. It dispatches these commands concurrently."""
import json
import os
import re
from pathlib import Path
import shutil
import subprocess
import sys
import tomllib
import xml.etree.ElementTree as ET


def run(*args, **options):
    env = os.environ.copy()
    # Ordinary build tools never need the signing identity or the SDK callback context.
    for key in ("PE_CODESIGN_PFX_PASSWORD", "PeCodeSignPfx", "PeCodeSignThumbprint",
                "PE_LOCAL_SIGN_THUMBPRINT", "PE_RELEASE_SIGN_MSI"):
        env.pop(key, None)
    return subprocess.run(args, check=True, env=env, **options)


def stage(name):
    local = os.getenv("PE_LOCAL_SIGN_THUMBPRINT")
    if (os.getenv("PE_RELEASE_SIGN_MSI") != "1" or os.getenv("PeDevSignDisabled") != "true"
            or os.getenv("PeDistributionBuild") != ("true" if local is None else "false")
            or "PE_RELEASE_MSI_PATH" in os.environ):
        raise SystemExit("SDK release.signMsi support is required before staging payloads.")
    if local is not None and (
        not re.fullmatch(r"[a-fA-F0-9]{40}", local) or local != os.getenv("PeCodeSignThumbprint")
        or os.getenv("PeSignTimestamp") != "false" or not Path(os.getenv("PeSignToolPath", "")).is_absolute()
        or os.getenv("PeCodeSignPfx") or os.getenv("PE_CODESIGN_PFX_PASSWORD")
    ):
        raise SystemExit("Expected only the SDK-resolved local signing identity and SignTool.")
    if Path.cwd() != Path(__file__).resolve().parents[1]:
        raise SystemExit("Run the SDK from this checkout root.")
    if os.name == "nt":
        for key in ("ProgramFiles", "ProgramFiles(x86)", "APPDATA", "LOCALAPPDATA", "USERPROFILE", "SystemRoot", "ComSpec"):
            if not os.getenv(key):
                raise SystemExit(f"Missing {key}. Repair the Windows environment with tools/dotnet-sandbox-safe.ps1.")

    product = json.loads(Path("product.payloads.json").read_text(encoding="utf-8"))
    if os.getenv("Build__Version") and os.environ["Build__Version"] != product["version"]:
        raise SystemExit("Build__Version cannot override product.payloads.json.")
    if os.getenv("Build__Configuration") or os.getenv("PeDesktopBundleYears"):
        raise SystemExit("The installer requires the full desktop matrix.")
    if product["years"] != ET.parse("Directory.Build.props").findtext(".//PeRevitYears").split(";"):
        raise SystemExit("Declare exactly the desktop release years from Directory.Build.props.")
    payload, = (p for p in product["payloads"] if p["type"] == "VersionedApp" and p["name"] == name)
    output = Path(payload["source"])
    signing_args = ["payload", name]
    prepared = os.getenv("GITHUB_ACTIONS") == "true"
    publish = ["dotnet", "publish", *(["--no-restore"] if prepared else [])]
    if name in ("host", "pea"):
        if not Path("ts/node_modules/.bin").is_dir():
            raise SystemExit("Install the TypeScript workspace once with mise run setup before building.")
        pnpm = shutil.which("pnpm")
        if not pnpm:
            raise SystemExit("pnpm is required. Run mise run setup.")
        run(pnpm, "--dir", "ts", "--filter", "@pe/" + name, "build:payload" if name == "host" else "build")
        launcher = "Pe.Host.Launcher" if name == "host" else "Pea.Launcher"
        published = Path(".artifacts/publish/installer/launchers") / name
        run(*publish, f"dotnet/Pe.Host.Launcher/{launcher}.csproj", "-c", "Release", "-r", "win-x64", "-o", published)
        shutil.copyfile(published / payload["entry"], output / payload["entry"])
        if name == "host":
            tray = output / "tray"
            if tray.exists():
                shutil.rmtree(tray)
            run(*publish, "dotnet/Pe.Host.Tray/Pe.Host.Tray.csproj", "-c", "Release", "-r", "win-x64", "-o", tray)
            if not (tray / "Pe.Host.Tray.exe").is_file():
                raise SystemExit(f"The tray publish did not produce Pe.Host.Tray.exe in {tray}.")
            if (output / "src").exists() or any(output.rglob("*.map")):
                raise SystemExit("Loose source and source maps must stay out of the host payload.")
            examples = Path(".artifacts/usage-index/examples.json")
            if examples.is_file():
                shutil.copyfile(examples, output / examples.name)
            else:
                print("No usage index. The installed Host ships without API examples.", file=sys.stderr)
        else:
            for native in ("liteparse.mjs", "liteparse.win32-x64-msvc.node", "pdfium.dll"):
                if (output / native).exists():
                    raise SystemExit(f"Only the host may stage {native}.")
    elif name in ("space", "runtime", "t3"):
        # Only the manifest's isolated output leaf may be replaced by a payload build.
        if output.resolve() != Path.cwd() / ".artifacts" / "publish" / "installer" / name:
            raise SystemExit(f"Unexpected {name} staging path: {output}")
        if name == "t3":
            run("node", "ts/apps/host/scripts/stage-t3-runtime.mjs", output)
        else:
            if output.exists():
                shutil.rmtree(output)
            output.mkdir(parents=True)
            if name == "space":
                run(*publish, "dotnet/Pe.Space.Runner/Pe.Space.Runner.csproj", "-c", "Release", "-f", "net48", "-o", output)
            else:
                pin = tomllib.loads(Path("mise.toml").read_text(encoding="utf-8"))["tools"]["node"]
                node = run("node", "-p", "JSON.stringify([process.version, process.platform, process.arch, process.execPath])",
                           stdout=subprocess.PIPE, text=True)
                version, platform, arch, exe = json.loads(node.stdout)
                if (version, platform, arch) != ("v" + pin, "win32", "x64"):
                    raise SystemExit("Use the mise-pinned Windows x64 Node.")
                signing_args.append(exe)
    else:
        raise SystemExit(f"No staging policy for {name}.")

    if name != "t3":
        # CI compiles once before SDK dispatch. Local checkouts can start cold, so give
        # concurrent builds isolated outputs. Runtime builds the final callback's copy.
        artifacts = Path(os.getenv("PeArtifactsRoot") or ".artifacts")
        signer = artifacts / "build/Build/Release/Build.dll"
        if not prepared:
            options = []
            if name != "runtime":
                root = artifacts / "signing" / name
                options = ["--artifacts-path", root, "-p:PeIsolatedBuild=false"]
                signer = root / "bin/Build/release/Build.dll"
            run("dotnet", "build", "build/Build.csproj", "-c", "Release", *options)
        subprocess.run(["dotnet", signer, *signing_args], check=True)
    prefix = f"app/bin/{name}/"
    for path in product["release"]["smokePaths"]:
        if path.startswith(prefix) and not (output / path.removeprefix(prefix)).is_file():
            raise SystemExit(f"Missing {name} payload file: {path}")


if __name__ == "__main__":
    stage(*sys.argv[1:])
