"""Milliseconds to look up a document's version, which every Read operation on a document now does first. It only reads.

    python tools/drives/session-a-version-cost.py --session a [<2026 alias>]
"""
import json, sys; sys.path.insert(0, "tools")
from pathlib import Path

import acceptance
from drive import Drive

ALIAS = next((a for a in sys.argv[1:] if not a.startswith("--") and a != "a"), "project-g-26")
COST = """using Autodesk.Revit.DB;
using Pe.Revit.Public.Db;
using System.Diagnostics;
double Round() {
    var clock = Stopwatch.StartNew();
    using (Document.GetDocumentVersion(doc)) { }
    DocumentTracker.BuildDocumentKey(doc);
    DocumentTracker.TryReadDocumentVersion(doc);
    return clock.Elapsed.TotalMilliseconds;
}
var first = Round();
var rounds = Enumerable.Range(0, 200).Select(_ => Round()).OrderBy(ms => ms).ToList();
Result(new { first, mean = rounds.Average(), median = rounds[100], p95 = rounds[190], max = rounds[199],
    elements = new FilteredElementCollector(doc).WhereElementIsNotElementType().GetElementCount() });
"""

with Drive("version-cost", needs=None if ALIAS.startswith("snowdon-") else "windows") as d:
    d.setup("--year", "2026", "--model", "snowdon-26=A.rvt")
    print("ANSWER version cost snowdon-26 " + json.dumps(d.script("cost on the sample model", COST, d.document())), flush=True)
    source = Path(acceptance.pick_models(["--model", ALIAS], "2026")[0][0])
    copy = d.root / "docs" / f"{ALIAS}-cost{len(d.steps)}.rvt"
    acceptance.copy_hashed(source, copy)
    d.open_model("open the large model", copy, *acceptance.detach(copy))
    doc = d.document(copy.name)
    print(f"ANSWER version cost {ALIAS} " + json.dumps(d.script("cost on the large model", COST, doc)), flush=True)
    close_args = ["docs", "close", "--launch", f"acc-{d.run}", "--doc-id", str(doc.get("docId") or doc.get("openId") or "")]
    if doc.get("fence"):
        close_args.extend(["--fence-json", json.dumps(doc["fence"])])
    d.sdk("close the large model", *close_args)
