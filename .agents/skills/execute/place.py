"""Read machine needs for local admission and configure the SDK feed for CI.

    python machine.py run <kind> [--needs anywhere|windows|revit|desk] [--here] [--plan] -- <command>
    python place.py sdk-feed    configure NuGet for the private SDK feed
    python place.py setup       configure the feed, restore pe-revit, and install Node dependencies
"""
import subprocess
import sys
import tomllib
import xml.etree.ElementTree as ET
from pathlib import Path

HERE = Path(__file__).resolve().parent
ROOT = HERE.parents[2]
MACHINE_NEEDS = ("anywhere", "windows", "revit", "desk")
SDK_FEED_NAME = "PeRevitSdkGitHub"
SDK_FEED_URL = "https://nuget.pkg.github.com/positive-energy-labs/index.json"


def validate_needs(needs):
    if needs not in MACHINE_NEEDS:
        raise ValueError(f"expected one of: {', '.join(MACHINE_NEEDS)}; got {needs!r}")


def decide(kind, needs=None, here=False):
    """Explain why this command stays on the desk."""
    table = tomllib.loads((HERE / "placement.toml").read_text("utf-8"))
    if needs is None:
        needs = table["kinds"].get(kind, "desk")
    validate_needs(needs)
    if here:
        return "--here"
    if needs == "desk":
        return "needs this desk"
    return f"the {needs} lane is not set up"


def route(argv):
    """Print a plan or pass the command to local admission without placement flags."""
    split = argv.index("--") if "--" in argv else len(argv)
    head, command = argv[:split], argv[split + 1:]
    needs = None
    if "--needs" in head:
        i = head.index("--needs")
        needs = head[i + 1] if i + 1 < len(head) else ""
        try:
            validate_needs(needs)
        except ValueError as error:
            print(f"--needs: {error}", file=sys.stderr)
            return 2, None
        del head[i:i + 2]
    here, plan = "--here" in head, "--plan" in head
    head = [a for a in head if a not in ("--here", "--plan")]
    kind = next((a for a in head if not a.startswith("-")), None)
    local = (None, head + ["--"] + command)
    if kind is None:
        return local  # the local runner owns the usage error
    message = f"place {kind}: this desk ({decide(kind, needs, here)})"
    if plan:
        print(message)
        return 0, None
    print(message, file=sys.stderr)
    return local


def configure_sdk_feed():
    """Replace the desk source on the runner. NuGet reads credentials from the job environment."""
    config = ROOT / "nuget.config"
    tree = ET.parse(config, parser=ET.XMLParser(target=ET.TreeBuilder(insert_comments=True)))
    for source in tree.findall("./packageSources/add"):
        if source.get("key") in ("pe-revit-sdk", SDK_FEED_NAME):
            source.set("key", SDK_FEED_NAME)
            source.set("value", SDK_FEED_URL)
            tree.write(config, encoding="utf-8", xml_declaration=True)
            return
    raise SystemExit("nuget.config is missing the pe-revit-sdk source")


def setup():
    configure_sdk_feed()
    subprocess.run(["dotnet", "tool", "restore"], check=True, cwd=ROOT)
    subprocess.run("pnpm install --frozen-lockfile", shell=True, check=True, cwd=ROOT / "ts")


if __name__ == "__main__":
    verb = sys.argv[1] if len(sys.argv) > 1 else ""
    if verb == "setup":
        sys.exit(setup())
    if verb == "sdk-feed":
        sys.exit(configure_sdk_feed())
    if verb == "selftest":
        assert decide("suite") == "the anywhere lane is not set up"
        assert decide("suite", "windows") == "the windows lane is not set up"
        assert decide("revit-test") == "the revit lane is not set up"
        assert decide("suite", here=True) == "--here"
        assert decide("light") == "needs this desk"
        print("ok")
        sys.exit(0)
    print(__doc__)
    sys.exit(2)
