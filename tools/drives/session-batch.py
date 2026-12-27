"""Every proof one Revit session owes, in one job. A stage that fails does not stop the ones that do not need it.

    python tools/workstation.py with-sdk-source -- python tools/drives/session-batch.py <reports folder> [--only desk|revit]
        [--fans <alias>] [--house]
    python tools/drives/session-batch.py <reports folder> --links <alias>      only list that model's links, beside the reports

`desk` needs no Revit: the harness tests, the load report reader, and the shipped reader in Windows Sandbox. `revit` runs the
drives and Revit tests in one Revit 2026, which stays open. A project model whose links could load from a share is not opened.
The drives use Autodesk's sample. `--house` uses the house the reports describe and captures its turned link, in the corridor that the
private space-extent-project-f.md beside the reports gives. `--fans` also reports a model's fans.
The summary is .artifacts/batch/<time>/summary.json; each stage's output is beside it, and links-*.json there holds real paths.
"""
import argparse, ctypes, hashlib, json, os, re, shutil, subprocess, sys, time, zlib; sys.path.insert(0, "tools")
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

import acceptance
from drive import PE_REVIT, Drive

SESSION = "session-batch"
HOUSE, SAMPLE = "project-f-26-standalone", "snowdon-26"  # the house the two reports describe, and Autodesk's sample
REPORTS = {"project-k.r10": "808b8ace02a17aad78d906c37592bf0bec4f536df3c8b8c242f7c63804a10e86",
           "project-a.r10": "376c3b6215a9738ac75be7a1e1ee45ed61dcaf103ba6ac9d845e78a69b42733d",
           "project-f-dd.rh9": "3f9542f475aa073d170c910f296d49e7c32392c221ecf4757dc2db4c17a5d185",
           "project-f.rh9": "dc2c0da1e7e081fc6e62344ae9d7173547b6ddf0c2874aace192a556ddac5963"}
COUNTS = {"project-k.r10": (52, 13), "project-a.r10": (151, 42)}  # rooms, systems; read by code that shares nothing with ours
TESTS = {"*Rooms_snapshot_without_a_view*": 1, "*Placement*ProofTests*": 47, "*DuctFirmNames*": 1, "*DuctPutBack*": 1,
         "*DuctWriteGuard*": 3, "*DuctSlotChain*": 3}
EXTENT = "dotnet/Pe.Revit.Tests/Proofs/SpaceExtentProofTests.cs"
ENDS = [ending.encode("utf-16-le") for ending in (".rvt", ".ifc", ".dwg", ".nwc", ".nwd")]
LINK = re.compile(r"(?:[A-Za-z]:[\\/]|\\\\|[A-Za-z][A-Za-z0-9 ]{2,20}://)[^\x00-\x1f\"<>|*?]+\Z")


def streams(data: bytes):
    """The file's bytes, then every compressed stream in it: Revit keeps an IFC link's path in one of those."""
    yield data
    at = -1
    while (at := data.find(b"\x1f\x8b\x08", at + 1)) >= 0:
        unzip, parts, here = zlib.decompressobj(31), [], at
        try:
            while not unzip.eof and here < len(data):
                parts.append(unzip.decompress(data[here:here + (1 << 16)]))
                here += 1 << 16
        except zlib.error:
            pass  # a stream split across the file still gives its first part
        yield b"".join(parts)


def links(path: Path) -> list[str]:
    found = set()
    for blob in streams(path.read_bytes()):
        lower = blob.lower()
        for ending in ENDS:
            at = -1
            while (at := lower.find(ending, at + 1)) >= 0:
                stop = at + len(ending)
                before = blob[max(stop % 2, stop - 600):stop].decode("utf-16-le", "ignore")
                found |= {hit[0] for hit in [LINK.search(before)] if hit}
    return sorted(found)


def shared(link: str) -> bool:
    """A link Revit could load from anywhere but a plain folder on this PC."""
    if "://" in link or link.startswith("\\\\"):
        return True
    if not os.path.exists(link):
        return False
    real = os.path.realpath(link).removeprefix("\\\\?\\")
    cloud = re.search(r"onedrive|google drive|my drive|shared drives|dropbox|egnyte|sharepoint", f"{link} {real}", re.I)
    return bool(real.startswith("\\\\") or cloud or ctypes.windll.kernel32.GetDriveTypeW(real[:3]) != 3)


def may_open(alias: str, needs: str = "") -> bool:
    """Whether opening a copy of this model can reach only this PC. The summary gets counts, never a path."""
    try:
        path = Path(acceptance.pick_models(["--model", alias], "2026")[0][0])
    except SystemExit as gone:
        return note(f"links of {alias}", None, why=str(gone))
    worksharing, found = acceptance.model_header(path, "Worksharing"), links(path)
    risky = [link for link in found if shared(link)]
    (out / f"links-{alias}.json").write_text(json.dumps({"links": found, "risky": risky}, indent=1), encoding="utf-8")
    why = ("its worksharing line cannot be read, so it might open attached" if not worksharing else
           "a link could load from a share or a cloud folder" if risky else
           f"it links an {needs} and no such path was found, so where that loads from is unknown"
           if needs and not any(link.lower().endswith(needs) for link in found) else None)
    return note(f"links of {alias}", not why, why=why, worksharing=worksharing.split("\n")[0].strip()[:40], detach=acceptance.detach(path),
                links=len(found), exist=sum(map(os.path.exists, found)), risky=len(risky))


def note(name: str, ok: bool | None, **facts) -> bool:
    """Keep one result. None means it did not run, which is never a pass."""
    summary[name] = {"result": {True: "PASS", False: "FAIL", None: "NOT RUN"}[ok], **facts}
    (out / "summary.json").write_text(json.dumps({"commit": commit, "stages": dict(summary)}, indent=1), encoding="utf-8")
    print(f"{summary[name]['result']} {name} {json.dumps(facts)[:1500]}", flush=True)
    return bool(ok)


def stage(name: str, *argv, limit: float = 1800, env: dict | None = None) -> bool:
    began, log = time.monotonic(), out / f"{name}.log"
    program = sys.executable if argv[0] == "python" else shutil.which(argv[0]) or argv[0]
    print(f"START {name}", flush=True)
    with log.open("wb") as said:
        try:
            code = subprocess.run([program, *map(str, argv[1:])], stdout=said, stderr=subprocess.STDOUT, stdin=subprocess.DEVNULL,
                                  timeout=limit, env=os.environ | (env or {})).returncode
        except (subprocess.TimeoutExpired, OSError) as stopped:
            code = f"{type(stopped).__name__}: {stopped}"[-300:]
    lines = log.read_text(encoding="utf-8", errors="replace").splitlines()
    return note(name, code == 0, exit=code, seconds=round(time.monotonic() - began), end=lines[-3 if code == 0 else -12:])


def sandbox() -> None:
    """The shipped reader on a Windows with no checkout, .NET or network, against counts our reader did not make."""
    import workstation
    sdk_sandbox = workstation.nuget_cache() / "pe.revit.sdk" / workstation.sdk_pin().lower() / "tools" / "release-sandbox"
    run, tool = out / "sandbox", str(sdk_sandbox / "sandbox.py")
    product, guest = run / "product", r"C:\Users\WDAGUtilityAccount\AppData\Local\Positive Energy\Pe.Tools"
    (run / "report").mkdir()
    shutil.copy("product.payloads.json", product)
    for name in COUNTS:
        shutil.copy(reports / name, run / "report" / name)
    if not stage("sandbox start", "python", tool, "start", "--run-dir", run, "--skip-vc-redist", "--no-network", "--map", f"{product}={guest}:rw",
                 "--map", f"{Path('tools/release-sandbox').resolve()}=C:\\Proof:ro", "--map", f"{run / 'report'}=C:\\Report:ro", limit=600):
        return
    ident = json.loads((run / "sandbox-session.json").read_text(encoding="utf-8-sig"))["id"]
    try:
        for name, counts in COUNTS.items():
            stage(f"sandbox read {name}", "python", tool, "exec", "--id", ident, "--ps", f"& C:\\Proof\\LoadReport.ps1 -InstalledRoot '{guest}' "
                  f"-Report C:\\Report\\{name} -Output C:\\GateEvidence\\{name}.json", limit=600)
            answer = run / "evidence" / f"{name}.json"
            read = json.loads(answer.read_text(encoding="utf-8-sig")) if answer.is_file() else {}
            note(f"shipped reader on {name}", read.get("proven") is True and read.get("dotnetInstalled") is False
                 and (read.get("rooms"), read.get("systems")) == counts, expected=counts, read=read)
    finally:
        stage("sandbox stop", "python", tool, "stop", "--id", ident, limit=300)


def desk() -> bool:
    with ThreadPoolExecutor() as pool:
        harness = pool.submit(lambda: all([stage(name, "python", f"tools/{name}.py") for name in ("test_acceptance", "test_drive")]))
        published = pool.submit(stage, "publish the reader", "python", "tools/workstation.py", "with-sdk-source", "--", "dotnet", "publish", "dotnet/Pe.Rhvac.Tool/Pe.Rhvac.Tool.csproj", "-c", "Release",
                                "-f", "net48", "-o", out / "sandbox/product/bin/rhvac").result()  # both builds share one obj folder
        shipped = pool.submit(sandbox) if published else note("shipped reader", None, why="it was not published")
        trusted = harness.result()  # those tests watch the processes a setup starts
        stage("shared-report", "python", "tools/drives/shared-report.py", *(reports / name for name in COUNTS))
        stage("rhvac-reader", "pnpm", "--dir", "ts/apps/host", "exec", "vp", "test", "run", "tests/rhvac-reader.test.ts")
        if published:
            shipped.result()
        return trusted


def revit() -> None:
    house = options.house and may_open(HOUSE, ".ifc")
    alias = HOUSE if house else SAMPLE

    def drive(name: str, script: str, *given) -> bool:
        return stage(name, "python", f"tools/drives/{script}.py", *given, "--session", SESSION, limit=7200)

    drive("J3", "report-to-ducts", alias, reports / "project-f-dd.rh9", reports / "project-f.rh9")
    drive("J1-split", "duct-split", alias)
    turned = Path(EXTENT).is_file()
    drive("Revit tests", "revit-tests", alias, *(f"{match}={count}" for match, count in (TESTS | ({"*RotatedLinkExtent*": 1} if turned else {})).items()))
    if options.fans and may_open(options.fans):
        drive("fans", "fans-ready", options.fans)
    if options.house and turned:
        capture(house)
    elif options.house:
        note("capture", None, why="e5/space-extent is not in this commit")


def capture(house: bool) -> None:
    """Every element box in a real corridor holds its triangles, in a Revit of its own: an attached one keeps the variables it began with."""
    recipe = reports / "space-extent-project-f.md"
    box = re.search(r"^-?[\d.]+(?:,-?[\d.]+){5}$", recipe.read_text(encoding="utf-8") if recipe.is_file() else "", re.M)
    if not (house and box):
        note("capture", None, why="the house may not be opened" if box else "space-extent-project-f.md gives no corridor")
        return
    copy, answer = Path(shutil.copy(acceptance.pick_models(["--model", HOUSE], "2026")[0][0], out / "extent.rvt")), reports / f"extent-{out.name}.json"
    if acceptance.detach(copy):
        note("capture", None, why="the model is workshared, and this test opens a file as it is")
        return
    passed = stage("capture test", *PE_REVIT, "test", "--project", "dotnet/Pe.Revit.Tests/Pe.Revit.Tests.csproj", "--year", "2026",
                   "--match", "*EveryElementBoxOfALocalModel*",
                   env={"PE_SPACE_EXTENT_MODEL": str(copy), "PE_SPACE_EXTENT_BOX": box[0], "PE_SPACE_EXTENT_OUTPUT": str(answer)})
    # The test passes on the host's own ducts when the link did not load, and only lists the shapes it could not close.
    facts = json.loads(answer.read_text(encoding="utf-8")) if answer.is_file() else {}
    opened = {shape: count for shape, count in facts.get("Shapes", {}).items() if "| OPEN |" in shape}
    unbounded = [shape for shape in opened if not shape.endswith("| OPEN | element box | extent")]
    note("capture", passed and 1000 <= facts.get("OffAxisLinkRows", 0) <= 1300 and bool(opened) and not unbounded, unbounded=unbounded,
         open=sum(opened.values()), **{key: facts.get(key) for key in ("Rows", "OffAxisLinkRows", "UnreadElements", "UnreadLinks")})


sys.stdout.reconfigure(encoding="utf-8", errors="replace")
parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
parser.add_argument("reports", type=lambda given: Path(given).resolve())
parser.add_argument("--only", choices=("desk", "revit"))
parser.add_argument("--fans")
parser.add_argument("--house", action="store_true")
parser.add_argument("--links")
options = parser.parse_args()
look = Drive("look", needs="windows")
reports, summary, commit = options.reports, {}, acceptance.git("rev-parse", "HEAD")
if options.links:
    out = reports
    sys.exit(not may_open(options.links))
for name, sha in REPORTS.items():
    if hashlib.sha256((reports / name).read_bytes()).hexdigest() != sha:
        sys.exit(f"{name} is not the report these counts were made from")
left = {run: json.loads((acceptance.run_dir(run) / "ev/open.json").read_text(encoding="utf-8"))["drive"] for run in look.left_open()}
if others := [run for run, owner in left.items() if owner != SESSION]:
    sys.exit(f"Another drive left {', '.join(others)} open in this checkout. A setup here would end it or stop because of it, and it is not ours to end.")
if left and options.only != "revit":
    sys.exit("Our own Revit is still open here, and the desk stage would end it. Use --only revit, or tear it down first.")
out = (Path(".artifacts/batch") / time.strftime("%m%d-%H%M%S")).resolve()
out.mkdir(parents=True)
trusted = options.only == "revit" or desk()
if options.only != "desk":
    revit() if trusted else note("Revit", None, why="the harness tests failed, so no setup may be trusted")
print(f"SUMMARY {out / 'summary.json'}")
sys.exit(any(row["result"] != "PASS" for row in summary.values()))
