using Autodesk.Revit.DB;
using System.Collections.Generic;
using System.Linq;
using Pe.Revit.Parameters;
using Pe.Revit.Takeoff;
var Prefixes = new[] { "Rooms Truth - ", "Room Truth - " };
var record = OwnerBlobStore.Read(doc, RoomsRegionRecord.Owner);
if (!record.MayOverwrite) throw new InvalidOperationException(record.Error);
var tracked = record.Data?["regions"];
var views = new List<object>();
foreach (var view in new FilteredElementCollector(doc).OfClass(typeof(ViewPlan)).Cast<ViewPlan>()
             .Where(v => !v.IsTemplate && Prefixes.Any(p => v.Name.StartsWith(p))))
{
    var rooms = new List<object>();
    foreach (var fr in new FilteredElementCollector(doc, view.Id).OfClass(typeof(FilledRegion)).Cast<FilledRegion>())
    {
        if (tracked?[fr.UniqueId] != null) continue;
        var loops = fr.GetBoundaries().Select(loop => loop.SelectMany(curve => {
            var t = curve.Tessellate();
            return t.Take(t.Count - 1).SelectMany(p => new[] { p.X, p.Y });
        }).ToArray()).Where(l => l.Length >= 6).ToList();
        if (loops.Count > 0) rooms.Add(new { elementId = fr.Id.Value, loops });
    }
    views.Add(new {
        view = view.Name, level = view.Name.Substring(Prefixes.First(p => view.Name.StartsWith(p)).Length), levelZ = view.GenLevel?.Elevation,
        document = doc.PathName, capturedUtc = DateTime.UtcNow, rooms
    });
}
Result(new { views });
