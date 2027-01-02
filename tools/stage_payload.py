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


def stage_publisher_policy(source, output, built_at):
    """Ship the publisher this build trusts. A release list signed before the build was committed is a replay."""
    target = output / source.name
    target.unlink(missing_ok=True)
    if not source.is_file():
        print("No release publisher policy. This build cannot update itself.", file=sys.stderr)
        return
    policy = json.loads(source.read_text(encoding="utf-8"))
    target.write_text(json.dumps({**policy, "trustedGenerationFloor": built_at}, indent=2) + "\n", encoding="utf-8")


def stage(name):
    local = os.getenv("PE_LOCAL_SIGN_THUMBPRINT")
    expected_dist = "true" if local is None else "false"
    if (os.getenv("PE_RELEASE_SIGN_MSI") != "1" or os.getenv("PeDevSignDisabled") != "true"
            or os.getenv("PeDistributionBuild") != expected_dist
            or "PE_RELEASE_MSI_PATH" in os.environ):
        raise SystemExit("SDK package environment (PE_RELEASE_SIGN_MSI=1, PeDevSignDisabled=true) is required before staging payloads.")
    signtool = os.getenv("PeSignToolPath", "")
    if local is not None and (
        not re.fullmatch(r"[a-fA-F0-9]{40}", local) or local != os.getenv("PeCodeSignThumbprint")
        or os.getenv("PeSignTimestamp") != "false"
        or (signtool and not Path(signtool).is_absolute())
        or os.getenv("PeCodeSignPfx") or os.getenv("PE_CODESIGN_PFX_PASSWORD")
    ):
        raise SystemExit("Expected only the SDK-resolved local signing identity and SignTool.")
    if Path.cwd().resolve() != Path(__file__).resolve().parents[1]:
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
    artifacts = Path(os.getenv("PeArtifactsRoot") or ".artifacts").resolve()
    if name != "runtime":
        artifacts = artifacts / "payload" / name
    os.environ["PeArtifactsRoot"] = f"{artifacts}{os.sep}"
    publish = ["dotnet", "publish"]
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
        staged_entry = published / payload["entry"]
        if not staged_entry.is_file() or staged_entry.stat().st_size == 0:
            raise SystemExit(f"The {launcher} publish did not produce {payload['entry']} in {published}.")
        output.mkdir(parents=True, exist_ok=True)
        shutil.copyfile(staged_entry, output / payload["entry"])
        if name == "host":
            tray = output / "tray"
            if tray.exists():
                shutil.rmtree(tray)
            run(*publish, "dotnet/Pe.Host.Tray/Pe.Host.Tray.csproj", "-c", "Release", "-r", "win-x64", "-o", tray)
            if not (tray / "Pe.Host.Tray.exe").is_file():
                raise SystemExit(f"The tray publish did not produce Pe.Host.Tray.exe in {tray}.")
            if (output / "src").exists() or any(output.rglob("*.map")):
                raise SystemExit("Loose source and source maps must stay out of the host payload.")
            committed = run("git", "log", "-1", "--format=%ct", stdout=subprocess.PIPE, text=True).stdout
            stage_publisher_policy(Path("release-publisher-policy.json"), output, int(committed))
            examples = Path(".artifacts/usage-index/examples.json")
            if examples.is_file():
                shutil.copyfile(examples, output / examples.name)
            else:
                print("No usage index. The installed Host ships without API examples.", file=sys.stderr)
        else:
            for native in ("liteparse.mjs", "liteparse.win32-x64-msvc.node", "pdfium.dll"):
                if (output / native).exists():
                    raise SystemExit(f"Only the host may stage {native}.")
    elif name in ("space", "rhvac", "runtime", "t3"):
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
                ours = [p for p in (output / payload["entry"], *output.glob("Pe.*.dll"))
                        if Path("dotnet", p.stem, f"{p.stem}.csproj").is_file()]
                for companion in (output / f"{payload['entry']}.config", *(p.with_suffix(".xml") for p in ours)):
                    if not companion.is_file():
                        raise SystemExit(f"The Space publish did not produce {companion.name}.")
            elif name == "rhvac":
                run(*publish, "dotnet/Pe.Rhvac.Tool/Pe.Rhvac.Tool.csproj", "-c", "Release", "-f", "net48", "-o", output)
                if not (output / payload["entry"]).is_file():
                    raise SystemExit(f"The load report reader publish did not produce {payload['entry']}.")
            else:
                pin = tomllib.loads(Path("mise.toml").read_text(encoding="utf-8"))["tools"]["node"]
                node = run("node", "-p", "JSON.stringify([process.version, process.platform, process.arch, process.execPath])",
                           stdout=subprocess.PIPE, text=True)
                version, platform, arch, exe = json.loads(node.stdout)
                if (version, platform, arch) != ("v" + pin, "win32", "x64"):
                    raise SystemExit("Use the mise-pinned Windows x64 Node.")
                shutil.copyfile(exe, output / payload["entry"])
    else:
        raise SystemExit(f"No staging policy for {name}.")


if __name__ == "__main__":
    stage(*sys.argv[1:])
