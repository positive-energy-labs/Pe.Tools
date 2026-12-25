"""One model's project folder and decision set, through a real central: its locals, a network path, a mapped drive,
Save As to a new central, an older stamp, and a detached copy. Also what Revit prints for a blank schedule cell.

    python tools/drives/session-a-homes.py --session a [<workshared 2026 alias>] [--detached]

`--detached` runs only the last part. The shared project folder is made inside the run. Nothing on the firm's drive is read or written.
"""
import json, socket, subprocess, sys; sys.path.insert(0, "tools")
from pathlib import Path

from drive import Drive

ALIAS = next((a for a in sys.argv[1:] if not a.startswith("--") and a != "a"), "project-f-26")
CENTRAL = """using Autodesk.Revit.DB;
var path = doc.IsWorkshared && !doc.IsDetached ? doc.GetWorksharingCentralModelPath() : null;
Result(new { title = doc.Title, doc.PathName, doc.IsDetached, central = path is null ? null : ModelPathUtils.ConvertModelPathToUserVisiblePath(path) });"""


def answer(what, value):
    print(f"ANSWER {what} {json.dumps(value)}", flush=True)


def windows(command):
    return subprocess.run(["pwsh", "-NoProfile", "-Command", command], capture_output=True, text=True, timeout=60)


with Drive("homes", needs=None if ALIAS.startswith("snowdon-") else "windows") as d:
    d.setup("--year", "2026", "--model", "snowdon-26=A.rvt")
    model = d.document()
    answer("blank-cells", d.script("blank Mark cells", Path(__file__).with_name("blank-schedule-cells.cs"), model))

    shared = d.root / "shared"
    for folder in ("Software/Pe.Tools", "Projects/alpha", "Projects/beta"):
        (shared / folder).mkdir(parents=True, exist_ok=True)
    d.command("restart the Host on a firm folder of this run", "python", "tools/acceptance.py", "host", d.run,
              env={"PE_TOOLS_SHARED_ROOT": str(shared / "Software" / "Pe.Tools")})
    home = lambda name, doc: d.read(name, "project.home.get", doc=doc)

    def opened(name, path):
        d.open_model(f"open {name}", path)
        doc = d.document(Path(path).name)
        seen = d.script(f"central path of {name}", CENTRAL, doc)
        answer(f"central-path {name}", seen)
        return doc, seen

    def detached_open(central, local):
        # Revit refuses to open a central beside one of its locals, even detached.
        d.sdk("close the central's local", "doc", "close", "--id", f"acc-{d.run}", "--doc", local["openId"], "--unsaved", "discard", "--release", "all")
        d.open_model("open the central detached", central, "--detach")
        detached = d.document(central.name)
        answer("detached stamped", {k: home("detached stamped", detached)[k] for k in ("state", "path", "set")})
        d.check("a detached open is not asked", d.last["state"] != "moved-or-copy", d.last)
        d.act("a detached model refuses a folder", "project.home.set", {"path": "Projects/beta"}, detached, refused="detached")

    if "--detached" in sys.argv:
        made = d.central(f"apart{len(d.steps)}", ALIAS, locals=1)
        local = made["locals"][0]
        d.act("choose the project folder", "project.home.set", {"path": "Projects/alpha"}, local)
        d.sdk("synchronize the local", "doc", "save", "--id", f"acc-{d.run}", "--doc", local["openId"], "--central", "--release", "all")
        detached_open(Path(made["central"]), local)
    else:
        made = d.central(f"homes{len(d.steps)}", ALIAS, locals=2)
        first, second = made["locals"]
        central = Path(made["central"])
        d.check("a new model has no stamp", home("first local before", first)["state"] == "unbound", d.last)
        d.act("choose the project folder", "project.home.set", {"path": "Projects/alpha"}, first)
        stamped = home("first local stamped", first)
        d.check("the first local is bound", stamped["state"] == "bound" and stamped["set"], stamped)
        answer("stamped", stamped | {"username": bool(stamped["username"])})
        d.sdk("synchronize the first local", "doc", "save", "--id", f"acc-{d.run}", "--doc", first["openId"], "--central", "--release", "all")
        d.sdk("reload the second local", "doc", "open", second["openId"], "--id", f"acc-{d.run}", "--reload")
        d.check("the second local has the same set and is not asked",
                {k: home("second local", second)[k] for k in ("state", "set")} == {"state": "bound", "set": stamped["set"]}, d.last)

        share = f"\\\\{socket.gethostname()}\\{central.drive[0]}$"
        taken = {line[0] for line in windows("(Get-PSDrive -PSProvider FileSystem).Name").stdout.split()}
        letter = next(c for c in "XWVUTS" if c not in taken)
        mapped = windows(f"New-SmbMapping -LocalPath {letter}: -RemotePath '{share}' -Persistent $false -ErrorAction Stop")
        d.check("a drive letter is mapped to the share", mapped.returncode == 0, mapped.stderr)
        try:
            for name, root in {"unc": share, "mapped": f"{letter}:"}.items():
                through = root + str(central)[2:]
                local = central.with_name(f"{central.stem}-{name}.rvt")
                d.script(f"make a local through {name}", """using Autodesk.Revit.DB;
    WorksharingUtils.CreateNewLocal(ModelPathUtils.ConvertUserVisiblePathToModelPath(Arg<string>("central")), ModelPathUtils.ConvertUserVisiblePathToModelPath(Arg<string>("local")));
    Result(new { made = true });""", model, input={"central": through, "local": str(local)})
                doc, seen = opened(name, local)
                read = home(f"home through {name}", doc)
                answer(f"home {name}", {"asked": through, **{k: read[k] for k in ("state", "set")}})
                d.check(f"the {name} local is bound to the same set", (read["state"], read["set"]) == ("bound", stamped["set"]), read)
                d.sdk(f"close {name}", "doc", "close", "--id", f"acc-{d.run}", "--doc", doc["openId"], "--unsaved", "discard", "--release", "all")
        finally:
            gone = windows(f"Remove-SmbMapping -LocalPath {letter}: -Force -UpdateProfile:$false")
            print(f"  unmapped {letter}: exit {gone.returncode} {gone.stderr.strip()[:200]}", flush=True)

        copied = central.with_name(f"{central.stem}-copy.rvt")
        d.script("save the first local as a new central", """using Autodesk.Revit.DB;
    var options = new SaveAsOptions { OverwriteExistingFile = false };
    options.SetWorksharingOptions(new WorksharingSaveAsOptions { SaveAsCentral = true });
    doc.SaveAs(Arg<string>("path"), options);
    Result(new { doc.PathName });""", first, input={"path": str(copied)})
        copy = d.document(copied.name)
        d.check("the new central asks", home("copy before the answer", copy)["state"] == "moved-or-copy", d.last)
        d.act("answer copy", "project.home.answer", {"answer": "copy"}, copy)
        fresh = home("copy after the answer", copy)
        d.check("the copy has its own set, from the original's",
                fresh["state"] == "bound" and fresh["set"] != stamped["set"] and fresh["from"] == stamped["set"], fresh)
        d.check("the original keeps its set and is not asked",
                {k: home("original after the copy", second)[k] for k in ("state", "set")} == {"state": "bound", "set": stamped["set"]}, d.last)

        d.script("put back an older stamp", """using Autodesk.Revit.DB;
    using var change = new Transaction(doc, "Older stamp");
    change.Start();
    doc.ProjectInformation.get_Parameter(new Guid("3c1f6f0e-7d0b-4a53-9a55-6f2f0f1c7a11")).Set("{\\"owner\\":\\"project-home\\",\\"version\\":1,\\"data\\":{\\"path\\":\\"Projects/alpha\\"}}");
    Result(new { status = change.Commit().ToString() });""", copy)
        old = home("older stamp", copy)
        d.check("an older stamp asks to confirm its folder", (old["state"], old["path"]) == ("rebind", "Projects/alpha"), old)
        d.act("keep the folder", "project.home.set", {"path": "Projects/alpha"}, copy)
        kept = home("older stamp confirmed", copy)
        d.check("keeping the folder binds a new set", kept["state"] == "bound" and kept["set"] not in (None, stamped["set"], fresh["set"]), kept)

        detached_open(central, second)
