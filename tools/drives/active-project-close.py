"""Can Pe still close its scratch projects after someone activates another project? (D-20)

    python tools/drives/active-project-close.py

In a fresh Revit: activate one saved project, as RevitScriptingPortTests does, then run OpScopeProofTests. If they pass, run
RevitScriptingPortTests and then OpScopeProofTests again, the order that failed. A probe before and after each step makes a project
from the default template and closes it. ANSWER lines carry the counts, the open documents and the active one; the drive fails if any test fails.
"""
import json, sys; sys.path.insert(0, "tools")

from drive import Drive, Failed

PROBE = """var ui = app;
var made = ui.Application.NewProjectDocument(ui.Application.DefaultProjectTemplate);
var title = made.Title;
string? error = null;
try { made.Close(false); } catch (Exception failure) { error = failure.Message; }
Result(new { error, made = title, active = ui.ActiveUIDocument?.Document.Title,
    open = ui.Application.Documents.Cast<Autodesk.Revit.DB.Document>().Where(d => d.IsValidObject).Select(d => d.Title).ToArray() });"""

ACTIVATE = """var ui = app;
var before = ui.ActiveUIDocument?.Document.Title;
var made = ui.Application.NewProjectDocument(ui.Application.DefaultProjectTemplate);
made.SaveAs(Arg<string>("path"));
made.Close(false);
var active = ui.OpenAndActivateDocument(Arg<string>("path")).Document.Title;
Result(new { before, active });"""

with Drive("active-close") as d:
    d.setup("--year", "2026", "--model", "snowdon-26=A.rvt")
    model = d.document()
    failed = []

    def probe(when):
        print(f"ANSWER probe {when}", json.dumps(d.script(f"probe {when}", PROBE, model)), flush=True)

    def test(name, when):
        try:
            said = d.test(f"{name} {when}", f"*{name}*", 2026, "--attach", "--id", f"acc-{d.run}")["summary"]
        except Failed as failure:
            failed.append(f"{name} {when}")
            said = str(failure)[:300]
        print(f"ANSWER {name} {when}: {said}", flush=True)

    probe("in a fresh Revit")
    print("ANSWER activated", json.dumps(d.script("activate a saved project", ACTIVATE, model,
                                                  input={"path": str(d.root / "docs" / f"{d.tag}activated.rvt")})), flush=True)
    probe("after activating")
    test("OpScopeProofTests", "after activating")
    if not failed:
        test("RevitScriptingPortTests", "after that")
        probe("after RevitScriptingPortTests")
        test("OpScopeProofTests", "after RevitScriptingPortTests")
    d.check("every test passed", not failed, failed)
