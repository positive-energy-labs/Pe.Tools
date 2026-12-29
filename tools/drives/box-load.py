"""How many drives a desk runs at once, and what each one's Revit loses by it. One ordinary drive: set up, work, tear down.

    for i in 1 2 3 4 5 6; do fleet run --needs windows-desk --no-wait --limit 15m --ref HEAD -- python tools/drives/box-load.py $i; done
    fleet stats --since 30m

The number only tells the runs apart. Each run works for two minutes and prints how long one read of the model took.
"""
import statistics, sys, time

sys.path.insert(0, "tools")
import acceptance
from drive import Drive

LOADED = """
var all = System.AppDomain.CurrentDomain.GetAssemblies().Where(a => a.GetName().Name == "Pe.App").Select(a => a.Location).ToArray();
Result(new { all });
"""
WALK = """
var ducts = new FilteredElementCollector(doc).WhereElementIsNotElementType().ToElements();
var named = ducts.Count(e => (e.Name ?? "").Length > 0 && e.get_BoundingBox(null) != null);
Result(new { count = ducts.Count, named });
"""

with Drive(f"box-load-{(sys.argv[1:] or ['1'])[0]}") as d:
    d.setup("--model", "snowdon-26=A.rvt")
    doc = d.document()
    loaded = d.script("which add-in Revit loaded", LOADED, doc)["all"]
    built = [acceptance.sha256_file(file) for file in (acceptance.CHECKOUT / "dotnet/Pe.App/bin/Debug.R26").rglob("Pe.App.dll")]
    d.check("Revit loaded the add-in built here", len(loaded) == 1 and acceptance.sha256_file(acceptance.Path(loaded[0])) in built,
            {"loaded": loaded, "built": built})
    took, counts, ends = [], set(), time.time() + 120
    while time.time() < ends:
        began = time.time()
        counts.add(d.script("walk the model", WALK, doc)["count"])
        took.append(time.time() - began)
    d.check("every walk saw the same model", len(counts) == 1, {"counts": sorted(counts)})
    print(f"LOAD {len(took)} walks, median {statistics.median(took):.2f} s, slowest {max(took):.2f} s", flush=True)
