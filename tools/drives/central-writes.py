"""Which Pe.Tools paths write to a central, and does the fixed build refuse them? (D-27)

    python tools/drives/central-writes.py            record what today's build does
    python tools/drives/central-writes.py --fixed    fail if any path writes, or refuses without a way on
    ... --saves    leave out how the Desk and Pea open a central, for a build that only refuses the saves

The central is a throwaway of this run, made from Revit's own template: a real model's missing links stop Restart from reopening it. First a local of it is saved, which must leave the central alone, and synchronized, which must
change it: that proves the hash sees a write. Then the central is opened from the Desk and with the call Pea sends, taking the default.
Save (also through a mapped drive and the network name), close with keep, the toolbar's Close, Reset, Restart and Stop with keep each start from the central
opened by Revit's own API and edited, so they mean the same on both builds. Ordinary files must save as before: a local Revit never saved (save, sync and close first), a saved local, the same local
through a mapped drive, a model that is not workshared, and a detached copy after Save As without its worksets. With them, Save As makes a new central, so its saves are refused.
The toolbar's Close is called inside Revit, not clicked: the choices it would offer are read, and each choice that saves is run. Each answer is printed as a PATH line. A person's own Save in Revit is not covered.
"""
import json, shutil, socket, subprocess, sys, time; sys.path.insert(0, "tools")
from pathlib import Path

import acceptance
from drive import Drive, Failed, own_sessions

FIXED, OPENINGS = "--fixed" in sys.argv, "--saves" not in sys.argv
NEW_LOCAL = """using Autodesk.Revit.DB;
WorksharingUtils.CreateNewLocal(ModelPathUtils.ConvertUserVisiblePathToModelPath(Arg<string>("central")), ModelPathUtils.ConvertUserVisiblePathToModelPath(Arg<string>("local")));
Result(true);"""
# Every edit adds a new material, since two locals that change one element make Revit ask the older one to reload first.
EDIT = """Transact("Drive: new material", () => { Autodesk.Revit.DB.Material.Create(doc, Arg<string>("name")); });
Result(new { modified = doc.IsModified });"""
OPEN = """using Autodesk.Revit.DB;
var opened = app.Application.OpenDocumentFile(ModelPathUtils.ConvertUserVisiblePathToModelPath(Arg<string>("path")), new OpenOptions());
Result(new { path = opened.PathName, detached = opened.IsDetached });"""

TOOLBAR = """using System.Reflection;
using Autodesk.Revit.DB;
using Pe.Revit.Public.Db;
app.OpenAndActivateDocument(Arg<string>("path"));
var active = app.ActiveUIDocument.Document;
var command = AppDomain.CurrentDomain.GetAssemblies().Select(a => a.GetType("Pe.App.Commands.CmdCloseModel")).Last(t => t is not null)!;
var links = command.GetMethod("Links", BindingFlags.Static | BindingFlags.NonPublic)!;
var holdings = DocumentHoldingsReader.Read(active, DocumentTracker.BuildDocumentKey(active).Id);
var offered = ((System.Collections.IEnumerable)links.Invoke(null, new object[] { active, holdings })!).Cast<object>().Select(link => link.ToString()).ToArray();
string said = "done";
if (Input["outcome"] is { } outcome) {
    var lifecycle = AppDomain.CurrentDomain.GetAssemblies().Select(a => a.GetType("Pe.Revit.Public.Ui.DocLifecycleOperations")).Last(t => t is not null);
    var run = lifecycle?.GetMethod("CloseWithHoldings") ?? command.GetMethod("RunOutcome", BindingFlags.Static | BindingFlags.NonPublic);
    if (run is not null) {
        try { run.Invoke(null, new object[] { app, outcome.ToString()! }); }
        catch (TargetInvocationException failure) { said = failure.InnerException!.Message; }
    }
}
Result(new { offered, said, active = active.PathName });"""
SAVE_DETACHED = """using Autodesk.Revit.DB;
var options = new SaveAsOptions();
options.SetWorksharingOptions(new WorksharingSaveAsOptions { SaveAsCentral = true });
doc.SaveAs(Arg<string>("path"), options);
Result(new { doc.PathName, doc.IsWorkshared, doc.IsDetached });"""
SDK = """using System.Reflection;
Result(AppDomain.CurrentDomain.GetAssemblies()
    .Where(a => a.GetName().Name!.StartsWith("PeSdk.PeTools_") || a.GetName().Name!.StartsWith("Pe.Revit."))
    .Select(a => a.GetName().Name + " " + a.GetCustomAttribute<AssemblyInformationalVersionAttribute>()?.InformationalVersion).Distinct().ToArray());"""


def windows(command):
    return subprocess.run(["pwsh", "-NoProfile", "-Command", command], capture_output=True, text=True, timeout=60)


with Drive("central-writes", needs="windows") as d:
    d.setup("--year", "2026", "--model", "snowdon-26=A.rvt")
    d.serve_pages()
    d.document()
    def current_session():
        return d.active_session_id()

    def current_revit():
        return {"kind": "sdk-session", "selection": {"id": current_session()}}

    folder = d.root / "docs" / f"{d.tag}writes"
    folder.mkdir()
    central, first_local = folder / f"writes{len(d.steps)}.rvt", folder / f"writes{len(d.steps)}-local.rvt"
    d.template_central(central, first_local)
    d.open_model("open the local", first_local)
    local = d.document(first_local.name)
    print("ANSWER SDK in this Revit", json.dumps(d.script("the SDK this Revit runs", SDK, local)), flush=True)
    record, wrong = [], []

    def note(row):
        record.append(row)
        print("PATH", json.dumps(row, ensure_ascii=False), flush=True)

    def rows():
        listed = d.sdk("open models", "docs", "list", "--launch", current_session())
        return listed if isinstance(listed, list) else (listed.get("documents") or [])

    def row_key(row):
        return row.get("key") or {}

    def row_path(row):
        return row_key(row).get("modelPath") or ""

    def row_central_path(row):
        return row_key(row).get("centralPath") or ""

    def row_is_detached(row):
        return bool(row_key(row).get("isDetached"))

    def row_open_id(row):
        fence = row.get("fence") or {}
        seq = fence.get("openSequence")
        return str(seq) if seq is not None else str(row_key(row).get("id") or "")

    def the_central(listed):
        return next((row for row in listed if not row_is_detached(row) and acceptance.same_path(row_path(row), str(central))), None)

    def lifetime(doc=None):
        active_id = current_session()
        status = d.sdk("this Revit", "session", "status", "--launch", active_id)
        process = (status.get("session") or status).get("process") or {}
        ticks = process.get("startTimeUtcTicks")
        start_utc = process.get("processStartUtc")
        if not start_utc and ticks is not None:
            unix_secs = (int(ticks) - 621355968000000000) / 10_000_000
            whole, frac = divmod(int(round(unix_secs * 1000)), 1000)
            start_utc = f"{time.strftime('%Y-%m-%dT%H:%M:%S', time.gmtime(whole))}.{frac:03d}Z"
        proc_payload = {
            "pid": process.get("pid"),
            "processStartUtc": start_utc or "",
            "executable": process.get("executable") or process.get("executablePath") or "Revit.exe",
        }
        input = {"session": {"selection": {"id": active_id}, "process": proc_payload}}
        return input | ({"document": {k: doc[k] for k in ("key", "fence")}} if doc else {})

    def close(name, doc):
        d.act(name, "instances.close", lifetime(doc) | {"unsaved": "discard"}, doc)

    def edit(name, doc):
        d.check(f"{name}: edited", d.script(name, EDIT, doc, input={"name": f"DRIVE {len(d.steps)} {time.strftime('%H%M%S')}"})["modified"], d.last)

    def anchor():
        """The plain model setup opened. Reset closes every model, so open it again when it is gone."""
        path = acceptance.load(d.run)["docs"][0]
        d.until("Revit answers", lambda: own_sessions(d.sessions(), d.run), 300)
        if not any(acceptance.same_path(row_path(row), path) for row in rows()):
            d.open_model("open the plain model again", path)
        return d.document()

    def opened_edited(name):
        """The central itself, open as if by hand, with an unsaved edit."""
        if not the_central(rows()):
            d.script(f"{name}: open the central in Revit", OPEN, anchor(), input={"path": str(central)})
        doc = d.document(central.name)
        edit(f"{name}: edit the central", doc)
        return doc

    def attempt(path, command, input, target):
        """Send one saving command and record whether the central's bytes changed."""
        before = acceptance.sha256_file(central)
        try:
            d.act(path, command, input, target)
            said, refused = "done", False
        except Failed as failure:
            said, refused = f"{failure} {failure.output}", True
        wrote = acceptance.sha256_file(central) != before
        note({"path": path, "wroteCentral": wrote, "refused": refused, "before": before, "after": acceptance.sha256_file(central), "said": said[:700]})
        if wrote or not refused or "save as" not in said.lower() or "without saving" not in said.lower():
            wrong.append(path)
        return refused

    def still_edited(name, doc):
        return d.script(f"{name}: is the edit still there", "Result(doc.IsModified);", doc)

    def left_open(path):
        """A refused save must leave the central open with its edit."""
        kept = the_central(rows())
        if not kept or not still_edited(path, d.document(central.name)):
            wrong.append(f"{path}: the edit was lost")

    def works(path, command, input, target, file, synced=False):
        """An ordinary save must succeed, change its own file, and change the central only when it synchronizes."""
        before = acceptance.sha256_file(file), acceptance.sha256_file(central)
        try:
            d.act(path, command, input, target)
            said = "done"
        except Failed as failure:
            said = f"{failure} {failure.output}"
        saved, reached = (acceptance.sha256_file(f) != b for f, b in zip((file, central), before))
        note({"ordinary": path, "worked": said == "done", "fileChanged": saved, "centralChanged": reached, "said": said[:700]})
        if said != "done" or not saved or reached != synced:
            wrong.append(path)

    def restarted(old, receipt=None):
        if isinstance(receipt, dict):
            result = receipt.get("result")
            if isinstance(result, dict):
                d._adopt_restarted_launch(result.get("result") if isinstance(result.get("result"), dict) else result)
        d.until("the restarted Revit answers", lambda: any(row["processId"] != old and row["openDocuments"]
                for row in own_sessions(d.sessions(), d.run, current_session())), 300)

    def through_a_mapped_drive(then):
        share = f"\\\\{socket.gethostname()}\\{central.drive[0]}$"
        taken = {line[0] for line in windows("(Get-PSDrive -PSProvider FileSystem).Name").stdout.split()}
        letter = next(c for c in "XWVUTS" if c not in taken)
        mapped = windows(f"New-SmbMapping -LocalPath {letter}: -RemotePath '{share}' -Persistent $false -ErrorAction Stop")
        d.check("a drive letter is mapped to the share", mapped.returncode == 0, mapped.stderr)
        try:
            then(lambda path: f"{letter}:{str(path)[2:]}")
        finally:
            gone = windows(f"Remove-SmbMapping -LocalPath {letter}: -Force -UpdateProfile:$false")
            print(f"  unmapped {letter}: exit {gone.returncode} {gone.stderr.strip()[:200]}", flush=True)

    def saves_and_closes(name, doc, file):
        edit(f"{name}: edit", doc)
        works(f"{name}: save", "instances.save", lifetime(doc) | {"to": {"kind": "self"}}, doc, file)
        edit(f"{name}: edit again", doc)
        works(f"{name}: close with keep", "instances.close", lifetime(doc) | {"unsaved": "keep"}, doc, file)

    def refuses_a_new_central(doc, file):
        """Save As with the worksets kept makes the detached copy a central of its own, so saving it is refused like any other."""
        edit("a detached copy saved as a new central: edit", doc)
        for how, command, input in (("save", "instances.save", {"to": {"kind": "self"}}), ("close with keep", "instances.close", {"unsaved": "keep"})):
            path, before = f"a detached copy saved as a new central: {how}", acceptance.sha256_file(file)
            try:
                d.act(path, command, lifetime(doc) | input, doc)
                said = "done"
            except Failed as failure:
                said = f"{failure} {failure.output}"
            kept = said != "done" and still_edited(path, doc)
            changed = acceptance.sha256_file(file) != before
            note({"path": path, "refused": said != "done", "editKept": kept, "fileChanged": changed, "said": said[:700]})
            if not kept or changed or "save as" not in said.lower():
                wrong.append(path)

    def new_local(name):
        """A local Revit has never saved. It is a byte copy of the central, so its own header still says it is one."""
        file = folder / f"{len(d.steps)}-new-local.rvt"
        d.script(f"{name}: make it", NEW_LOCAL, d.document(), input={"central": str(central), "local": str(file)})
        d.open_model(f"{name}: open it", file)
        doc = d.document(file.name)
        edit(f"{name}: edit", doc)
        return doc, file

    def ordinary_files():
        doc, new = new_local("a new local, sync first")
        works("a new local: sync before any save", "instances.save", lifetime(doc) | {"to": {"kind": "central"}}, doc, new, synced=True)
        close("close the synchronized local", doc)
        doc, new = new_local("a new local, close first")
        works("a new local: close with keep before any save", "instances.close", lifetime(doc) | {"unsaved": "keep"}, doc, new)
        if any(row_open_id(row) == doc["openId"] for row in rows()):
            close("close the refused local", doc)
        file = Path(local["path"])
        saves_and_closes("a local", local, file)

        def mapped(through):
            d.open_model("open the local through a mapped drive", through(file))
            doc = d.document(file.name)
            matched = next(r for r in rows() if row_open_id(r) == doc["openId"])
            print("ANSWER the mapped local", json.dumps({"path": row_path(matched), "centralPath": row_central_path(matched)}), flush=True)
            edit("the mapped local: edit", doc)
            works("a local through a mapped drive: save", "instances.save", lifetime(doc) | {"to": {"kind": "self"}}, doc, file)
            edit("the mapped local: edit again", doc)
            works("a local through a mapped drive: sync", "instances.save", lifetime(doc) | {"to": {"kind": "central"}}, doc, file, synced=True)
            edit("the mapped local: edit a third time", doc)
            works("a local through a mapped drive: close with keep", "instances.close", lifetime(doc) | {"unsaved": "keep"}, doc, file)
        through_a_mapped_drive(mapped)

        plain = d.root / "docs" / f"{d.tag}{len(d.steps)}-plain.rvt"
        shutil.copyfile(acceptance.load(d.run)["modelCopies"][0]["source"], plain)
        d.open_model("open a model that is not workshared", plain)
        saves_and_closes("not workshared", d.document(plain.name), plain)

        for worksets in ("kept", "stripped"):
            file_ = d.root / "docs" / f"{d.tag}{len(d.steps)}-detached-{worksets}.rvt"
            opened_raw = d.open_model(f"open the central detached, worksets {worksets}", central, "--detach")
            opened = opened_raw.get("document") if isinstance(opened_raw, dict) and isinstance(opened_raw.get("document"), dict) else opened_raw
            if worksets == "kept":
                d.script("Save As the detached copy", SAVE_DETACHED, d.document(central.name), input={"path": str(file_)})
            else:
                save_args = ["docs", "save", "--launch", current_session(), "--doc-id", str((opened.get("key") or {}).get("id") or ""),
                             "--mode", "save-as", "--target", file_]
                if opened.get("fence"):
                    save_args.extend(["--fence-json", json.dumps(opened["fence"])])
                d.sdk("save the detached copy without worksets", *save_args)
                if not any(acceptance.same_path(row_path(row), str(file_)) for row in rows()):
                    d.open_model("open the saved copy", file_)
            if worksets == "kept" and FIXED:
                refuses_a_new_central(d.document(file_.name), file_)
            else:
                saves_and_closes(f"a detached copy after Save As, worksets {worksets}", d.document(file_.name), file_)
            for row in rows():
                if row_is_detached(row) or acceptance.same_path(row_path(row), str(file_)):
                    close_args = ["docs", "close", "--launch", current_session(), "--doc-id", str(row_key(row).get("id") or "")]
                    if row.get("fence"):
                        close_args.extend(["--fence-json", json.dumps(row["fence"])])
                    d.sdk("close what is left of it", *close_args)

        d.open_model("open the local again", file)
        doc = d.document(file.name)
        edit("a local: edit before Restart", doc)
        old = lifetime()
        before = acceptance.sha256_file(file), acceptance.sha256_file(central)
        restart_receipt = None
        try:
            restart_receipt = d.act("a local: Restart with keep", "instances.restart", old | {"unsaved": "keep"}, current_revit())
            said = "done"
        except Failed as failure:
            said = f"{failure}"
        restarted(old["session"]["process"]["pid"], restart_receipt)
        saved, reached = (acceptance.sha256_file(f) != b for f, b in zip((file, central), before))
        back = any(acceptance.same_path(row_path(row), str(file)) for row in rows())
        # The plain model has gained a window by now, and Restart cannot give it back in a background session (D-28).
        plain_window = "doc.background-no-window" in said and Path(acceptance.load(d.run)["docs"][0]).name in said
        note({"ordinary": "a local: Restart with keep", "worked": said == "done", "onlyD28": plain_window, "reopened": back, "fileChanged": saved, "centralChanged": reached, "said": said[:700]})
        if not (said == "done" or plain_window) or not saved or reached or not back:
            wrong.append("a local: Restart with keep")
        if not back:
            d.open_model("open the local after Restart", file)
        doc = d.document(file.name)
        edit("a local: edit before Sync", doc)
        works("a local: sync", "instances.save", lifetime(doc) | {"to": {"kind": "central"}}, doc, file, synced=True)
        close("close the ordinary local", doc)

    start = acceptance.sha256_file(central)
    edit("edit the local", local)
    works("a new local: first save", "instances.save", lifetime(local) | {"to": {"kind": "self"}}, local, first_local)
    d.check("saving a local leaves the central alone", acceptance.sha256_file(central) == start)
    works("that local: first sync", "instances.save", lifetime(local) | {"to": {"kind": "central"}}, local, first_local, synced=True)
    d.check("a deliberate sync changes the central, so the hash sees a write", acceptance.sha256_file(central) != start)
    d.recent(central)
    if OPENINGS:
        close("close the local", local)
        d.recent_listed(central)
    else:
        ordinary_files()

    start = acceptance.sha256_file(central)
    print("ANSWER the central before any path", start, flush=True)

    def opening(path, how):
        had = {row_open_id(row) for row in rows()}
        says = how()
        new = [row for row in rows() if row_open_id(row) not in had]
        itself = the_central(new)
        note({"path": path, "opensTheCentralItself": bool(itself), "opened": [{"path": row_path(row), "isDetached": row_is_detached(row)} for row in new], "said": says[:600]})
        if itself:
            wrong.append(path)
        for row in new:
            model_path = row_path(row)
            close(f"{path}: close it", d.document(Path(model_path).name if model_path else (row_key(row).get("title") or "")))
        d.check(f"{path}: opening and closing left the central alone", acceptance.sha256_file(central) == start)

    def from_desk():
        name, count = "Desk, default choice", len(rows())
        picture = d.path(name, ".png", len(d.steps) + 1)
        output = d.command(name, "node", "--import", "jiti/register", "tests/e2e/open-review-live.ts", d.origin, f"Revit 2026 · {current_session()}",
                           central.stem, "default", str(picture), "open", limit=1200, cwd=acceptance.CHECKOUT / "ts")
        shown = json.loads(next(line for line in output.splitlines() if line.startswith("PAGE "))[5:])["shown"]
        d.check("the Desk opened something", len(rows()) > count, d.last)
        return f"{shown['chosen']}: {shown['says']}"

    def from_pea(**choice):
        try:
            receipt = d.act(f"the call Pea sends {choice}", "instances.open", {"source": str(central), "into": {"session": {"id": current_session()}}, **choice}, {"kind": "host"})
        except Failed as failure:
            return f"refused: {failure}"
        return json.dumps(receipt["result"].get("plan"))

    unmeasured = None
    if OPENINGS:
        try:
            opening("Desk opens the central, default choice", from_desk)
        except Failed as failure:
            unmeasured = failure  # the saving paths do not depend on it, so it fails the drive only at the end
        opening("Pea opens the central, no choice made", from_pea)
        # That refusal names copy:false, so it is the call Pea sends next.
        opening("Pea opens the central with copy false", lambda: from_pea(copy=False))

    doc = opened_edited("save")
    if attempt("save", "instances.save", lifetime(doc) | {"to": {"kind": "self"}}, doc):
        left_open("save")

    doc = opened_edited("close with keep")
    if attempt("close with keep", "instances.close", lifetime(doc) | {"unsaved": "keep"}, doc):
        left_open("close with keep")

    def by_another_name(how, path):
        d.script(f"open the central through {how}", OPEN, anchor(), input={"path": path})
        doc = d.document(central.name)
        edit(f"edit the central open through {how}", doc)
        if attempt(f"save through {how}", "instances.save", lifetime(doc) | {"to": {"kind": "self"}}, doc) and not still_edited(f"save through {how}", doc):
            wrong.append(f"save through {how}: the edit was lost")
        close(f"close the central open through {how}", doc)

    def central_gone():
        """Nothing can say whose file a never-saved local is once its central is unreachable, so its save must be refused."""
        doc, file = new_local("a new local, its central gone")
        before, away = acceptance.sha256_file(file), central.with_name("renamed-away.rvt")
        central.rename(away)
        try:
            d.act("save a new local, its central gone", "instances.save", lifetime(doc) | {"to": {"kind": "self"}}, doc)
            said, refused = "done", False
        except Failed as failure:
            said, refused = f"{failure} {failure.output}", True
        finally:
            away.rename(central)
        kept = refused and still_edited("a new local, its central gone", doc)
        note({"path": "save a new local, its central gone", "refused": refused, "editKept": kept, "fileChanged": acceptance.sha256_file(file) != before, "said": said[:700]})
        if not kept or acceptance.sha256_file(file) != before or "save as" not in said.lower():
            wrong.append("save a new local, its central gone")
        close("close the local whose central was gone", doc)
    if the_central(rows()):
        close("close the central", d.document(central.name))
    through_a_mapped_drive(lambda through: by_another_name("a mapped drive", through(central)))
    by_another_name("its network name", f"\\\\{socket.gethostname()}\\{central.drive[0]}${str(central)[2:]}")
    if FIXED:
        central_gone()

    for outcome in ("SaveAndKeepAll", "SaveAndReleaseUnchanged", "SyncAndReleaseAll") if FIXED else ("SaveAndKeepAll",):
        opened_edited(f"toolbar {outcome}")
        before = acceptance.sha256_file(central)
        did = d.script(f"toolbar Close, {outcome}", TOOLBAR, d.document(central.name), input={"path": str(central), "outcome": outcome})
        time.sleep(5)  # Revit runs the Close it was sent after the script returns
        after = acceptance.sha256_file(central)
        note({"path": f"toolbar Close, {outcome}", "wroteCentral": after != before, "before": before, "after": after, **did})
        if after != before or "save as" not in did["said"].lower() or any("Outcome = Save" in link or "Outcome = Sync" in link for link in did["offered"]):
            wrong.append(f"toolbar Close, {outcome}")
        if FIXED:
            left_open(f"toolbar Close, {outcome}")

    opened_edited("Reset with keep")
    if attempt("Reset with keep", "instances.reset", lifetime() | {"unsaved": "keep"}, current_revit()):
        left_open("Reset with keep")

    opened_edited("Stop question")
    asked = d.command("what Stop says", "node", "--import", "jiti/register", "tests/e2e/revit-settings-page.ts", d.origin, current_session(), "stop",
                      str(d.path("what Stop says", ".png", len(d.steps) + 1)), limit=900, cwd=acceptance.CHECKOUT / "ts")
    print("ANSWER Stop says", next(line for line in asked.splitlines() if line.startswith("PAGE "))[5:], flush=True)

    first = lifetime()
    if attempt("Restart with keep", "instances.restart", first | {"unsaved": "keep"}, current_revit()):
        left_open("Restart with keep")
    else:
        restarted(first["session"]["process"]["pid"], d.last)
        record[-1]["reopenedTheCentral"] = bool(the_central(rows()))

    opened_edited("Stop with keep")
    if attempt("Stop with keep", "instances.stop", lifetime() | {"unsaved": "keep"}, current_revit()):
        left_open("Stop with keep")
        close("close the central without saving", d.document(central.name))
        active_id = current_session()
        if any((r.get("launchId") or "").lower() == active_id.lower() for r in d.sdk("this Revit", "session", "list")):
            d.sdk("stop Revit", "session", "stop", "--launch", active_id, "--unsaved", "discard")

    d.keep("central-writes", record)
    d.check("the Desk's own open was measured", unmeasured is None, str(unmeasured))
    if FIXED:
        d.check("no path writes to the central, each refusal names a way on, and ordinary files save", not wrong, wrong)
