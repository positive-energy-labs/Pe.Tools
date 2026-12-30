"""Prepare a CI runner's checkout for the private SDK feed.

    python tools/ci_setup.py sdk-feed   point nuget.config's SDK source at the GitHub Packages feed
    python tools/ci_setup.py setup      sdk-feed, then restore the SDK tool, the solution, the R24
                                        add-in and Release Space runner, and build the native op catalog
                                        (run after `pnpm --dir ts install`)

NuGet reads the feed credential from the environment in the restore step; this script never sees it.
"""
import os
import subprocess
import sys
import xml.etree.ElementTree as ET
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
import workstation

SDK_FEED_NAME = "PeRevitSdkGitHub"
SDK_FEED_URL = "https://nuget.pkg.github.com/positive-energy-labs/index.json"


def checkout_root():
    out = subprocess.run(["git", "rev-parse", "--show-toplevel"], check=True, capture_output=True, text=True).stdout
    return Path(out.strip()).resolve()


def configure_sdk_feed(root):
    """Replace the local SDK source with PE_SDK_FEED (if set) or the GitHub Packages feed."""
    explicit_feed = os.environ.get("PE_SDK_FEED", "").strip()
    feed_key = "pe-revit-sdk" if explicit_feed else SDK_FEED_NAME
    feed_url = str((root / Path(explicit_feed).expanduser()).resolve()) if explicit_feed else SDK_FEED_URL
    config = root / "nuget.config"
    tree = ET.parse(config, parser=ET.XMLParser(target=ET.TreeBuilder(insert_comments=True)))
    for source in tree.findall("./packageSources/add"):
        if source.get("key") in ("pe-revit-sdk", SDK_FEED_NAME):
            source.set("key", feed_key)
            source.set("value", feed_url)
            tree.write(config, encoding="utf-8", xml_declaration=True)
            return
    raise SystemExit("nuget.config is missing the pe-revit-sdk source")


def restore(root):
    configure_sdk_feed(root)
    subprocess.run(["dotnet", "tool", "restore"], check=True, cwd=root)
    subprocess.run(["dotnet", "restore", "Pe.Tools.slnx", "-p:Configuration=Debug.R25"], check=True, cwd=root)
    # Workspace verification and Host tests build these configurations after the feed credential is gone.
    subprocess.run(["dotnet", "restore", "dotnet/Pe.App/Pe.App.csproj", "-p:Configuration=Debug.R24"], check=True, cwd=root)
    subprocess.run(["dotnet", "restore", "dotnet/Pe.Space.Runner/Pe.Space.Runner.csproj", "-p:Configuration=Release"], check=True, cwd=root)


def setup(root):
    restore(root)
    if workstation.stage_npm_client() != 0:
        raise SystemExit("Failed to stage @positive-energy/revit-client tarball")
    # Every TypeScript command resolves the ignored native catalog projections, build output of C#.
    subprocess.run(["node", "ts/packages/host-contracts/scripts/ops-catalog-hash.ts"], check=True, cwd=root)


if __name__ == "__main__":
    verb = sys.argv[1] if len(sys.argv) > 1 else ""
    if verb == "sdk-feed":
        sys.exit(configure_sdk_feed(checkout_root()))
    if verb == "restore":
        sys.exit(restore(checkout_root()))
    if verb == "setup":
        sys.exit(setup(checkout_root()))
    print(__doc__)
    sys.exit(2)
