"""Journey J1 ("Ducts decisions"), the part one PC proves against a throwaway central in Revit 2026.

    python tools/drives/ducts-decisions.py [<workshared mechanical 2026 alias, default project-f-26>] [--keep]

By default all files live inside the run's folder. Pass --drive-scratch=<existing scratch folder> for
the single-PC Google Drive check. It runs a-two-locals with a new temporary project on Drive and keeps
a copy of the decision as evidence. Revit works on local copies in both modes.
Each piece runs as its own d.part so a failure in one does not stop the others:

  a-two-locals:
    Two locals of one central in one Revit, bound to one project folder made inside the run.
    An "ignore open end" ruling recorded on local A must appear on local B in the Host's decisions.read,
    in local B's ducts.pricing effective assumptions, and on local B's Ducts page under Team decisions.
    Wrong product would show: local B unbound or on a different set id after reload; decisions.read on
    local B missing the ruling; ducts.pricing on local B not ignoring the open end; or Team decisions
    on local B omitting the ruling or flagging it Needs review / Can't check.

  b-save-as-copy:
    A fresh local of the central is saved as a new central. Pe must ask "moved-or-copy" and refuse
    decisions.read until answered. After answering "copy", the copy must receive a new decision set seeded
    with the source's decisions, and later decisions on either side must never reach the other.
    Wrong product would show: state staying "bound" after Save As; decisions.read succeeding before the
    answer; the copy reusing the source set id or missing source decisions; or a post-copy decision
    leaking between source and copy in either direction.

  c-renumbering-by-sync:
    Both locals create new ducts before either synchronizes, an "ignore open end" ruling is recorded on
    local B's new duct, then local A synchronizes first and local B second so Revit renumbers local B's
    duct while keeping its UniqueId. Element ids are read before and after; if Revit renumbered nothing,
    the step fails with "NOT PROVEN". Afterward, the ruling must still belong to that duct in local B's
    and local A's ducts.pricing and on local B's Ducts page under the new element id without Needs review.
    Wrong product would show: "NOT PROVEN" if renumbering did not occur; the ruling disappearing or
    failing to apply after the element id changed; or the Ducts page showing the stale id or Can't check.

  d-split:
    A duct with an "ignore open end" ruling on end 0 is split with MechanicalUtils.BreakCurve. The split
    alone must not move the ruling; the Ducts page must flag it Needs review (length and end movement)
    and offer Move to <new half>. After accepting the move, only the new half's end 0 is ignored.
    Wrong product would show: the ruling moving silently on split; no Needs review flag; no Move to
    offer; or both halves (or only the old half) staying ignored after the move.

  e-linked-element:
    A throwaway linked model with a Structural Framing solid beside a duct is linked into local A.
    Note on scope: Ducts' own finding rulings (product="ducts", cells "assumptions"/"roles") cannot
    target linked elements on this commit — ts/products/ducts/domain/src/rulings.ts:40 rejects
    ref.placement, ts/products/ducts/domain/src/work-subject.ts:14 rejects ref.value.placement,
    ts/products/ducts/web/src/duct-systems/screen/screen.tsx:538-540 filters Team decisions to
    product==="ducts", and dotnet/Pe.Revit.Global/Lib/Mep/DuctSnapshots.cs:54 walks only the host
    Document. On the Ducts page itself, the 3D picture DOES hold decisions on linked elements via
    ts/apps/web/src/scene/picture/picture.tsx:800-824 and ts/apps/web/src/work/recorded-decisions.tsx:117-125
    (product="space", cell="note", subject="UniqueId:<element>@/<linkInstance>"). This part drives
    that real Ducts-page linked-element decision across a real RevitLinkType.Reload() after the link
    file is edited and saved.
    Wrong product would show: the linked element unpickable or missing its decision input in the Ducts
    3D picture; decisions.read failing to return the linked decision; Reload failing or dropping the
    link's UniqueId; or the decision vanishing from decisions.read or the Ducts page after reload.
"""
import hashlib, json, os, sys, uuid; sys.path.insert(0, "tools")
from contextlib import ExitStack
from pathlib import Path
from tempfile import TemporaryDirectory
from urllib.parse import quote

import acceptance
from drive import Drive, Failed, short

ALIAS = next(
    (arg for before, arg in zip(sys.argv, sys.argv[1:]) if not arg.startswith("--") and before not in ("--session", "--when-idle")),
    "project-f-26",
)
DRIVE_SCRATCH = next((arg.partition("=")[2] for arg in sys.argv if arg.startswith("--drive-scratch=")), None)


class Parts:
    def __init__(self, d: Drive):
        self.d, self.results = d, {}

    def run(self, name: str, fn, *needs: str):
        if missing := [need for need in needs if self.results.get(need)]:
            self.results[name] = f"not run, because it needs {', '.join(missing)}"
            return print(f"NOT RUN {name}: it needs {', '.join(missing)}", flush=True)
        self.results[name] = "it did not end"
        try:
            value = fn()
        except Exception as error:
            if self.d.watch["back"] or self.d.watch["late"]:
                raise
            self.results[name] = short(str(error)) if isinstance(error, Failed) else self.d.between_steps(error, error.__traceback__)
            return print(f"PART FAILED {name}, going on with what does not need it", flush=True)
        self.results[name] = None
        print(f"PART PASSED {name}", flush=True)
        return value

    def finish(self) -> None:
        if failed := {name: why for name, why in self.results.items() if why}:
            raise Failed("\n  ".join(f"part {name}: {why}" for name, why in failed.items()))

PLAIN = """using System;
using System.Collections.Generic;
using System.Linq;
using Autodesk.Revit.DB;
using Autodesk.Revit.DB.Mechanical;
List<Connector> Ends(Duct duct) => duct.ConnectorManager.Connectors.Cast<Connector>().Where(c => c.ConnectorType == ConnectorType.End).OrderBy(c => c.Id).ToList();
bool Plain(Duct duct) => Ends(duct) is { Count: 2 } ends && ends[0].Id == 0 && ends[1].Id == 1
    && duct.ConnectorManager.Connectors.Size == 2 && ends[0].Origin.DistanceTo(ends[1].Origin) > 6;
var ducts = new FilteredElementCollector(doc).OfClass(typeof(Duct)).Cast<Duct>().Where(Plain).OrderBy(d => d.Id.Value).ToList();
"""

OPEN = PLAIN + """
var end = Arg<int>("end");
Element Fitting(Duct duct) => Ends(duct)[end].AllRefs.Cast<Connector>().Select(c => c.Owner)
    .FirstOrDefault(o => o.Id != duct.Id && o.Category?.BuiltInCategory == BuiltInCategory.OST_DuctFitting);
var skip = Arg<int>("skip");
var excluded = Arg<string>("not");
var duct = ducts.Where(d => d.UniqueId != excluded && Fitting(d) is not null && Ends(d)[1 - end].IsConnected).Skip(skip).FirstOrDefault();
if (duct is not null) Transact("Open one duct end", () => { doc.Delete(Fitting(duct).Id); });
Result(duct is null ? null : new { elementId = duct.Id.Value, uniqueId = duct.UniqueId, system = duct.MEPSystem?.Name });
"""

NEW_LOCAL = """using Autodesk.Revit.DB;
WorksharingUtils.CreateNewLocal(
    ModelPathUtils.ConvertUserVisiblePathToModelPath(Arg<string>("central")),
    ModelPathUtils.ConvertUserVisiblePathToModelPath(Arg<string>("local")));
Result(new { made = true });
"""

SAVE_AS_CENTRAL = """using Autodesk.Revit.DB;
var options = new SaveAsOptions { OverwriteExistingFile = false };
options.SetWorksharingOptions(new WorksharingSaveAsOptions { SaveAsCentral = true });
doc.SaveAs(Arg<string>("path"), options);
Result(new { path = doc.PathName });
"""

CREATE_DUCT = """using System;
using System.Linq;
using Autodesk.Revit.DB;
using Autodesk.Revit.DB.Mechanical;
var offsetX = Arg<double>("offsetX");
var systemName = Arg<string>("systemName");
var systemType = new FilteredElementCollector(doc).OfClass(typeof(MechanicalSystemType)).Cast<MechanicalSystemType>()
    .First(t => t.SystemClassification == MEPSystemClassification.SupplyAir);
var ductType = new FilteredElementCollector(doc).OfClass(typeof(DuctType)).Cast<DuctType>()
    .OrderByDescending(t => t.Shape == ConnectorProfileType.Round).First();
var level = new FilteredElementCollector(doc).OfClass(typeof(Level)).Cast<Level>().OrderBy(l => l.Elevation).First();
Duct created = null;
Transact("Create unsynchronized duct", () => {
    created = Duct.Create(doc, systemType.Id, ductType.Id, level.Id, new XYZ(offsetX, 0, 10), new XYZ(offsetX + 10, 0, 10));
    doc.Regenerate();
    if (created.MEPSystem is { } sys) sys.Name = systemName;
});
Result(new { elementId = created.Id.Value, uniqueId = created.UniqueId, system = created.MEPSystem?.Name });
"""

READ_DUCT = """using Autodesk.Revit.DB;
using Autodesk.Revit.DB.Mechanical;
var duct = (Duct)doc.GetElement(Arg<string>("uniqueId"));
Result(new { elementId = duct.Id.Value, uniqueId = duct.UniqueId, system = duct.MEPSystem?.Name });
"""

SPLIT = """using System.Linq;
using Autodesk.Revit.DB;
using Autodesk.Revit.DB.Mechanical;
var duct = (Duct)doc.GetElement(Arg<string>("uniqueId"));
XYZ At(Duct of, int end) => of.ConnectorManager.Connectors.Cast<Connector>().Single(c => c.ConnectorType == ConnectorType.End && c.Id == end).Origin;
var (start, stop) = (At(duct, 0), At(duct, 1));
ElementId made = null;
Transact("Split one duct", () => { made = MechanicalUtils.BreakCurve(doc, duct.Id, start + (stop - start) * 0.4); });
var other = (Duct)doc.GetElement(made);
Result(new {
    made = made.Value,
    uniqueId = other.UniqueId,
    keptEnd0 = At(duct, 0).IsAlmostEqualTo(start),
    keptEnd1 = At(duct, 1).IsAlmostEqualTo(stop),
    madeHasEnd0 = At(other, 0).IsAlmostEqualTo(start)
});
"""

LINK_ADD = PLAIN + """
var anchor = ducts.Where(d => !string.IsNullOrWhiteSpace(d.MEPSystem?.Name))
    .GroupBy(d => d.MEPSystem.Name).OrderBy(group => group.Count()).ThenBy(group => group.Key)
    .First().First();
var mid = (Ends(anchor)[0].Origin + Ends(anchor)[1].Origin) * 0.5;
var linkPath = Arg<string>("linkPath");
var source = app.Application.NewProjectDocument(app.Application.DefaultProjectTemplate);
string elementUniqueId = null;
long elementId = 0;
int saves = 0;
try {
    using var tx = new Transaction(source, "Create linked structural box");
    tx.Start();
    var pts = new[] {
        new XYZ(mid.X - 3, mid.Y + 2, mid.Z - 3),
        new XYZ(mid.X + 3, mid.Y + 2, mid.Z - 3),
        new XYZ(mid.X + 3, mid.Y + 8, mid.Z - 3),
        new XYZ(mid.X - 3, mid.Y + 8, mid.Z - 3)
    };
    var loop = new CurveLoop();
    for (var i = 0; i < pts.Length; i++) loop.Append(Line.CreateBound(pts[i], pts[(i + 1) % pts.Length]));
    var solid = GeometryCreationUtilities.CreateExtrusionGeometry(new[] { loop }, XYZ.BasisZ, 6);
    var shape = DirectShape.CreateElement(source, new ElementId(BuiltInCategory.OST_StructuralFraming));
    shape.SetShape(new GeometryObject[] { solid });
    tx.Commit();
    elementUniqueId = shape.UniqueId;
    elementId = shape.Id.Value;
    source.SaveAs(linkPath, new SaveAsOptions { OverwriteExistingFile = true });
    using var version = Document.GetDocumentVersion(source);
    saves = version.NumberOfSaves;
} finally {
    source.Close(false);
}
ElementId linkTypeId = ElementId.InvalidElementId;
RevitLinkInstance linkInstance = null;
Transact("Link throwaway model", () => {
    using var mp = ModelPathUtils.ConvertUserVisiblePathToModelPath(linkPath);
    using var options = new RevitLinkOptions(false);
    linkTypeId = RevitLinkType.Create(doc, mp, options).ElementId;
    linkInstance = RevitLinkInstance.Create(doc, linkTypeId);
});
var center = linkInstance.GetTotalTransform().OfPoint(mid + new XYZ(0, 5, 0));
Result(new {
    linkTypeId = linkTypeId.Value,
    linkInstanceId = linkInstance.Id.Value,
    linkInstanceUniqueId = linkInstance.UniqueId,
    elementId,
    elementUniqueId,
    category = "Structural Framing",
    center = new[] { center.X, center.Y, center.Z },
    saves,
    system = anchor.MEPSystem.Name
});
"""

LINK_RELOAD = """using System.IO;
using Autodesk.Revit.DB;
var linkPath = Arg<string>("linkPath");
var editPath = Arg<string>("editPath");
var linkTypeId = new ElementId(Arg<long>("linkTypeId"));
var linkInstanceId = new ElementId(Arg<long>("linkInstanceId"));
var elementUniqueId = Arg<string>("elementUniqueId");
var linkInstance = (RevitLinkInstance)doc.GetElement(linkInstanceId);
int savesBefore;
using (var beforeVersion = Document.GetDocumentVersion(linkInstance.GetLinkDocument())) {
    savesBefore = beforeVersion.NumberOfSaves;
}
File.Copy(linkPath, editPath, overwrite: true);
var edited = app.Application.OpenDocumentFile(editPath);
try {
    using var tx = new Transaction(edited, "Bump linked model revision");
    tx.Start();
    var target = edited.GetElement(elementUniqueId);
    target.get_Parameter(BuiltInParameter.ALL_MODEL_INSTANCE_COMMENTS)?.Set("reloaded");
    tx.Commit();
    edited.Save();
} finally {
    edited.Close(false);
}
File.Copy(editPath, linkPath, overwrite: true);
string loadResult;
using (var reloaded = ((RevitLinkType)doc.GetElement(linkTypeId)).Reload()) {
    loadResult = reloaded.LoadResult.ToString();
}
var afterDoc = ((RevitLinkInstance)doc.GetElement(linkInstanceId)).GetLinkDocument();
int savesAfter;
using (var afterVersion = Document.GetDocumentVersion(afterDoc)) {
    savesAfter = afterVersion.NumberOfSaves;
}
var afterElement = afterDoc.GetElement(elementUniqueId);
Result(new {
    loadResult,
    savesBefore,
    savesAfter,
    linkInstanceUniqueId = ((RevitLinkInstance)doc.GetElement(linkInstanceId)).UniqueId,
    elementUniqueId = afterElement?.UniqueId
});
"""

REHEARSED = bool(os.environ.get("PE_REHEARSAL"))

needs = "windows" if DRIVE_SCRATCH is not None or (not REHEARSED and not ALIAS.startswith("snowdon-")) else None
name = "ducts-decisions" if DRIVE_SCRATCH is None else "ducts-decisions-drive"
with ExitStack() as cleanup, Drive(name, needs=needs) as d:
    if DRIVE_SCRATCH is not None:
        scratch = Path(DRIVE_SCRATCH)
        d.check("use the existing Google Drive scratch", scratch.is_dir() and scratch.name == "_spike-drive-20261224")
        shared = Path(cleanup.enter_context(TemporaryDirectory(prefix="j1-", dir=scratch)))
        project = "Projects/j1"
    else:
        shared = Path(os.environ["PE_TOOLS_SHARED_ROOT"]).parents[1] if REHEARSED else d.root / "shared"
        project = f"Projects/{d.tag}j1"
    d.setup("--web", "--year", "2026", "--model", "snowdon-26=A.rvt")
    for folder in ("Software/Pe.Tools", project):
        (shared / folder).mkdir(parents=True, exist_ok=True)
    d.command(
        "restart the Host on a firm folder of this run",
        "python",
        "tools/acceptance.py",
        "host",
        d.run,
        "--web",
        "--reuse-build",
        env={"PE_TOOLS_SHARED_ROOT": str(shared / "Software/Pe.Tools")},
        limit=1200,
    )

    session = f"acc-{d.run}"
    anchor = d.document()
    hub = d.central("j1", ALIAS, locals=2)
    local_a, local_b = hub["locals"]
    central = Path(hub["central"])

    def home(name, doc):
        return d.read(name, "project.home.get", doc=doc)

    def priced(name, doc, system):
        return d.value(name, "ducts.pricing", doc, system=[system])

    def ignored(name, doc, system):
        return set(priced(name, doc, system)["survey"]["effective"]["assumptions"])

    def stage_ignore(doc, finding):
        route, at = "/pe/route-state/duct-systems", f"?target={quote(doc['key'], safe='')}"
        revision = d.http("Ducts revision", "GET", route + at)["revision"]
        d.http(
            f"stage ignore {finding}",
            "POST",
            f"{route}/apply{at}",
            {
                "expectedRevision": revision,
                "press": str(uuid.uuid4()),
                "label": "Ignore an open end",
                "patches": [
                    {
                        "path": ["assumptions", finding, "edit"],
                        "value": {"value": {"kind": "verdict", "verdict": "ignore"}},
                    }
                ],
            },
        )

    def split_page(doc, system, step, made=None):
        d.keep("duct-split", {"system": system, "made": made}, numbered=False)
        d.command(
            f"Ducts page {step}",
            "node",
            "--import",
            "jiti/register",
            "tests/e2e/duct-split.ts",
            d.origin,
            doc["key"],
            d.evidence,
            step,
            limit=900,
            cwd=acceptance.CHECKOUT / "ts",
        )

    def j1_page(name, doc, mode, spec):
        d.keep("j1-page", spec, numbered=False)
        d.command(
            name,
            "node",
            "--import",
            "jiti/register",
            "tests/e2e/duct-decisions-j1.ts",
            d.origin,
            doc["key"],
            d.evidence,
            mode,
            limit=900,
            cwd=acceptance.CHECKOUT / "ts",
        )

    def open_end(doc, end, excluded=""):
        for skip in range(5):
            duct = d.script(
                f"open end {end}, try {skip + 1}",
                OPEN,
                doc,
                input={"skip": skip, "end": end, "not": excluded},
            )
            if duct and duct["system"]:
                issues = priced(f"issues of {duct['system']}", doc, duct["system"])["network"]["issues"]
                if any(issue["id"] == f"open-end:{duct['uniqueId']}:{end}" for issue in issues):
                    return duct
        d.check(f"a duct has an open end {end}", False, excluded)
        return None

    def sync(name, doc):
        d.sdk(name, "doc", "save", "--id", session, "--doc", doc["openId"], "--central", "--release", "all")

    def reload_local(name, doc):
        d.sdk(name, "doc", "open", doc["openId"], "--id", session, "--reload")

    d.check("local A starts unbound", home("local A before bind", local_a)["state"] == "unbound", d.last)
    d.act("bind local A to the project folder", "project.home.set", {"path": project}, local_a)
    stamped = home("local A after bind", local_a)
    d.check("local A is bound", stamped["state"] == "bound" and stamped["set"], stamped)
    sync("synchronize local A after binding", local_a)
    reload_local("reload local B after binding", local_b)
    used_for_a = {"uniqueId": ""}

    def part_a():
        """Two locals share one decision set: a ruling recorded on local A appears on local B's page and Host read."""
        read_a = home("local A home", local_a)
        read_b = home("local B home", local_b)
        d.check(
            "both locals share the same bound decision set",
            read_a["state"] == "bound"
            and read_b["state"] == "bound"
            and read_a["set"] == read_b["set"] == stamped["set"]
            and read_b["path"] == project,
            {"a": read_a, "b": read_b},
        )
        duct = open_end(local_a, 0)
        used_for_a["uniqueId"] = duct["uniqueId"]
        finding = f"open-end:{duct['uniqueId']}:0"
        sync("synchronize local A with the opened end", local_a)
        reload_local("reload local B to see the opened end", local_b)

        stage_ignore(local_a, finding)
        j1_page(
            "Ducts page on local A records the ruling",
            local_a,
            "record",
            {"system": duct["system"], "tag": "part-a-local-a", "elementId": duct["elementId"]},
        )
        d.check(
            "local A ignores the open end",
            finding in (now_a := ignored("local A ignored", local_a, duct["system"])),
            sorted(now_a),
        )

        host_b = d.act("Host reads local B decisions", "decisions.read", {}, local_b)["result"]
        d.check(
            "Host decisions.read on local B holds local A's ruling",
            any(
                row["key"]["product"] == "ducts"
                and row["key"]["cell"] == "assumptions"
                and row["key"]["subject"] == f"UniqueId:{duct['uniqueId']}#port:0"
                and (row.get("inEffect") or {}).get("decision", {}).get("value") == "ignore"
                for row in host_b["decisions"]
            ),
            host_b,
        )
        d.check(
            "local B Ducts pricing uses local A's ruling",
            finding in (now_b := ignored("local B ignored", local_b, duct["system"])),
            sorted(now_b),
        )
        j1_page(
            "Ducts page on local B shows local A's ruling",
            local_b,
            "see",
            {"system": duct["system"], "tag": "part-a-local-b", "elementId": duct["elementId"]},
        )
        if DRIVE_SCRATCH is not None:
            store = shared / project / "Pe.Tools/.pe/decisions" / stamped["set"]
            files = list(store.glob("*.json"))
            d.check("Google Drive contains one decision file", len(files) == 1, [file.name for file in files])
            file, = files
            data = file.read_bytes()
            decision = json.loads(data)
            d.keep("drive-decision", {"file": file.name, "bytes": len(data), "decision": decision}, numbered=False)
            d.check("the Drive file holds the ruling read by local B",
                    hashlib.sha256(data).hexdigest() == file.stem
                    and decision["key"]["subject"] == f"UniqueId:{duct['uniqueId']}#port:0"
                    and decision["value"] == "ignore", file.name)

    def part_b():
        """Save As a new central asks moved-or-copy, seeds the copy's set, and isolates later decisions both ways."""
        source_tag = f"source-before-copy-{uuid.uuid4().hex[:8]}"
        source_key = {
            "product": "ducts",
            "cell": "assumptions",
            "ruling": "open-end",
            "subject": f"UniqueId:{source_tag}#port:0",
        }
        d.act(
            "record a source decision before Save As",
            "decisions.record",
            {
                "saw": [],
                "decision": {
                    "kind": "value",
                    "key": source_key,
                    "label": "source before copy",
                    "value": "ignore",
                    "why": "Recorded on source before Save As.",
                },
            },
            local_a,
        )
        source_before = d.act("read source decisions before Save As", "decisions.read", {}, local_a)["result"]

        for_copy = central.with_name(f"{central.stem}-for-copy.rvt")
        copied = central.with_name(f"{central.stem}-copy.rvt")
        d.script(
            "create a local to Save As a new central",
            NEW_LOCAL,
            anchor,
            input={"central": str(central), "local": str(for_copy)},
        )
        d.open_model("open the local to Save As", for_copy)
        source_local = d.document(for_copy.name)
        copy = None
        try:
            d.script("Save As a new central", SAVE_AS_CENTRAL, source_local, input={"path": str(copied)})
            copy = d.document(copied.name)
            d.check(
                "Pe asks moved or copied on the new central",
                home("copy before answer", copy)["state"] == "moved-or-copy",
                d.last,
            )
            d.act(
                "decisions.read refuses before answering moved or copy",
                "decisions.read",
                {},
                copy,
                refused="Answer moved or copy first",
            )
            d.act("answer copy", "project.home.answer", {"answer": "copy"}, copy)
            fresh = home("copy after answer", copy)
            d.check(
                "the copy has a new decision set copied from the source",
                fresh["state"] == "bound"
                and fresh["set"]
                and fresh["set"] != stamped["set"]
                and fresh["from"] == stamped["set"],
                fresh,
            )
            copy_start = d.act("read copy decisions right after answer", "decisions.read", {}, copy)["result"]
            expected_subjects = {row["key"]["subject"] for row in source_before["decisions"]}
            copied_subjects = {row["key"]["subject"] for row in copy_start["decisions"]}
            d.check(
                "the copy starts with every source decision",
                expected_subjects <= copied_subjects and source_key["subject"] in copied_subjects,
                {"expected": sorted(expected_subjects), "copied": sorted(copied_subjects)},
            )

            copy_only_key = {
                "product": "ducts",
                "cell": "assumptions",
                "ruling": "open-end",
                "subject": f"UniqueId:copy-only-{uuid.uuid4().hex[:8]}#port:0",
            }
            source_only_key = {
                "product": "ducts",
                "cell": "assumptions",
                "ruling": "open-end",
                "subject": f"UniqueId:source-only-{uuid.uuid4().hex[:8]}#port:0",
            }
            d.act(
                "record a decision on the copy only",
                "decisions.record",
                {
                    "saw": [],
                    "decision": {
                        "kind": "value",
                        "key": copy_only_key,
                        "label": "copy only",
                        "value": "ignore",
                        "why": "Only on the copy.",
                    },
                },
                copy,
            )
            d.act(
                "record a decision on the source only",
                "decisions.record",
                {
                    "saw": [],
                    "decision": {
                        "kind": "value",
                        "key": source_only_key,
                        "label": "source only",
                        "value": "ignore",
                        "why": "Only on the source.",
                    },
                },
                local_b,
            )
            copy_after = d.act("read copy decisions after divergence", "decisions.read", {}, copy)["result"]
            source_after = d.act("read source decisions after divergence", "decisions.read", {}, local_b)["result"]
            copy_after_subjects = {row["key"]["subject"] for row in copy_after["decisions"]}
            source_after_subjects = {row["key"]["subject"] for row in source_after["decisions"]}
            d.check(
                "the copy sees its own decision and never the source's new one",
                copy_only_key["subject"] in copy_after_subjects
                and source_only_key["subject"] not in copy_after_subjects,
                sorted(copy_after_subjects),
            )
            d.check(
                "the source sees its own decision and never the copy's new one",
                source_only_key["subject"] in source_after_subjects
                and copy_only_key["subject"] not in source_after_subjects,
                sorted(source_after_subjects),
            )
        finally:
            if copy is not None:
                d.sdk(
                    "close the copy central",
                    "doc",
                    "close",
                    "--id",
                    session,
                    "--doc",
                    copy["openId"],
                    "--unsaved",
                    "discard",
                )

    def part_c():
        """Both locals create ducts before syncing so Revit renumbers local B's duct; its ruling survives."""
        sync("synchronize local A before part c", local_a)
        reload_local("reload local B before part c", local_b)
        tag = uuid.uuid4().hex[:6]
        d.script(
            "create an unsynchronized duct on local A",
            CREATE_DUCT,
            local_a,
            input={"offsetX": 500.0, "systemName": f"J1-SYNC-A-{tag}"},
        )
        before = d.script(
            "create an unsynchronized duct on local B",
            CREATE_DUCT,
            local_b,
            input={"offsetX": 600.0, "systemName": f"J1-SYNC-B-{tag}"},
        )
        finding = f"open-end:{before['uniqueId']}:0"
        stage_ignore(local_b, finding)
        j1_page(
            "Ducts page on local B records the ruling before synchronize",
            local_b,
            "record",
            {"system": before["system"], "tag": "part-c-before", "elementId": before["elementId"]},
        )
        d.check(
            "local B ignores its new duct's open end before synchronize",
            finding in (pre := ignored("local B ignored before sync", local_b, before["system"])),
            sorted(pre),
        )

        sync("synchronize local A first so it claims the lower element ids", local_a)
        sync("synchronize local B second so Revit renumbers its duct", local_b)
        after = d.script("read local B duct id after synchronize", READ_DUCT, local_b, input={"uniqueId": before["uniqueId"]})

        with d.step("Revit renumbered local B's duct on synchronize") as row:
            row["evidence"] = str(d.keep("renumbering-ids", {"before": before, "after": after}))
            if after["elementId"] == before["elementId"]:
                raise Failed(
                    f"NOT PROVEN: Revit did not renumber duct {before['uniqueId']} on synchronize (still #{after['elementId']})",
                    output=json.dumps({"before": before, "after": after}, indent=2),
                )

        d.check(
            "the duct kept its UniqueId across renumbering",
            after["uniqueId"] == before["uniqueId"],
            {"before": before, "after": after},
        )
        post_b = priced("local B Ducts pricing after renumbering", local_b, after["system"])
        renumbered_subject = f"UniqueId:{before['uniqueId']}#port:0"
        renumbered_sha = next(
            (
                (row.get("inEffect") or {}).get("sha256")
                for row in post_b["decisions"]["decisions"]
                if row["key"]["product"] == "ducts"
                and row["key"]["cell"] == "assumptions"
                and row["key"]["subject"] == renumbered_subject
            ),
            None,
        )
        renumbered_review = next(
            (review for review in post_b["rulingReviews"] if review["ruling"] == renumbered_sha),
            None,
        )
        d.check(
            "the ruling still belongs to the renumbered duct in local B's pricing",
            finding in post_b["survey"]["effective"]["assumptions"]
            and any(
                seg["id"] == after["elementId"] and seg["uniqueId"] == after["uniqueId"]
                for seg in post_b["network"]["segments"]
            )
            and renumbered_review is not None
            and renumbered_review["check"]["state"] == "unchanged",
            {
                "assumptions": sorted(post_b["survey"]["effective"]["assumptions"]),
                "segments": [
                    {"id": s["id"], "uniqueId": s["uniqueId"]} for s in post_b["network"]["segments"]
                ],
                "review": renumbered_review,
            },
        )
        reload_local("reload local A to see the renumbered duct", local_a)
        post_a = priced("local A Ducts pricing after reload", local_a, after["system"])
        d.check(
            "local A also sees the ruling on the renumbered duct",
            finding in post_a["survey"]["effective"]["assumptions"]
            and any(
                seg["id"] == after["elementId"] and seg["uniqueId"] == after["uniqueId"]
                for seg in post_a["network"]["segments"]
            ),
            sorted(post_a["survey"]["effective"]["assumptions"]),
        )
        j1_page(
            "Ducts page on local B shows the ruling on the renumbered duct",
            local_b,
            "see",
            {"system": after["system"], "tag": "part-c-renumbered", "elementId": after["elementId"]},
        )

    def part_d():
        """A duct with an ignored open end is split; the finding is flagged and the page offers to move it."""
        duct = open_end(local_a, 0, excluded=used_for_a["uniqueId"])
        finding = f"open-end:{duct['uniqueId']}:0"
        stage_ignore(local_a, finding)
        j1_page(
            "Ducts page records the ruling before split",
            local_a,
            "record",
            {"system": duct["system"], "tag": "part-d-before", "elementId": duct["elementId"]},
        )
        d.check(
            "end 0 is ignored before the split",
            finding in (now := ignored("ignored before split", local_a, duct["system"])),
            sorted(now),
        )
        split = d.script("split the ruled duct", SPLIT, local_a, input={"uniqueId": duct["uniqueId"]})
        d.check(
            "Revit kept end 1 on the original duct and gave end 0 to the new half",
            split["keptEnd1"] and split["madeHasEnd0"] and not split["keptEnd0"],
            split,
        )
        moved = f"open-end:{split['uniqueId']}:0"
        d.check(
            "the split alone did not move the ruling",
            moved not in (after_split := ignored("ignored right after split", local_a, duct["system"])),
            sorted(after_split),
        )
        split_page(local_a, duct["system"], "move", made=split["made"])
        settled = ignored("ignored after moving the ruling", local_a, duct["system"])
        d.check(
            "only the new half's open end is ignored after the move",
            moved in settled and finding not in settled,
            sorted(settled),
        )

    def part_e():
        """A decision about a linked element on the Ducts 3D picture survives editing and reloading the link."""
        link_folder = d.root / "docs" / f"{d.tag}link"
        link_folder.mkdir(parents=True, exist_ok=True)
        link_path = link_folder / "linked-structure.rvt"
        edit_path = link_folder / "linked-structure-edit.rvt"
        linked = d.script("create and link a throwaway structural model", LINK_ADD, local_a, input={"linkPath": str(link_path)})
        note = "Keep clear of this"
        linked_key = {
            "product": "space",
            "cell": "note",
            "subject": f"UniqueId:{linked['elementUniqueId']}@/{linked['linkInstanceUniqueId']}",
        }
        picture = {"system": linked["system"], "note": note, "linkedElement": linked["elementUniqueId"], "center": linked["center"]}
        j1_page(
            "record a decision on the linked element from the Ducts page",
            local_a,
            "linked-record",
            {**picture, "tag": "part-e-before"},
        )
        before_read = d.act("Host reads the linked decision before reload", "decisions.read", {"key": linked_key}, local_a)["result"]
        d.check(
            "Host decisions.read holds the linked element decision before reload",
            any((row.get("inEffect") or {}).get("decision", {}).get("value") == note for row in before_read["decisions"]),
            before_read,
        )
        reloaded = d.script(
            "edit the linked file and reload the link",
            LINK_RELOAD,
            local_a,
            input={
                "linkPath": str(link_path),
                "editPath": str(edit_path),
                "linkTypeId": linked["linkTypeId"],
                "linkInstanceId": linked["linkInstanceId"],
                "elementUniqueId": linked["elementUniqueId"],
            },
        )
        d.check(
            "the link reloaded cleanly and kept its UniqueIds",
            reloaded["loadResult"] == "LinkLoaded"
            and reloaded["savesAfter"] > reloaded["savesBefore"]
            and reloaded["linkInstanceUniqueId"] == linked["linkInstanceUniqueId"]
            and reloaded["elementUniqueId"] == linked["elementUniqueId"],
            reloaded,
        )
        after_read = d.act("Host reads the linked decision after reload", "decisions.read", {"key": linked_key}, local_a)["result"]
        d.check(
            "Host decisions.read still holds the linked element decision after reload",
            any((row.get("inEffect") or {}).get("decision", {}).get("value") == note for row in after_read["decisions"]),
            after_read,
        )
        j1_page(
            "Ducts page still shows the linked element decision after reload",
            local_a,
            "linked-see",
            {**picture, "tag": "part-e-after"},
        )

    parts = Parts(d)
    parts.run("a-two-locals", part_a)
    if DRIVE_SCRATCH is None:
        parts.run("b-save-as-copy", part_b)
        parts.run("c-renumbering-by-sync", part_c)
        parts.run("d-split", part_d)
        parts.run("e-linked-element", part_e)
    parts.finish()
