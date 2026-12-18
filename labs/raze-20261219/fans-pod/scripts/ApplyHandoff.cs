// Apply the Fans Pod's native handoff on a DISPOSABLE copy of the Chadds model.
//
// Contract (handoff/native-handoff.json, schema pe.fans-pod.native-handoff/1):
//   targets[]  element id + UniqueId + the state the capture observed (location, HVAC connector origins,
//              sizes, connected-or-not) and its sha256 fingerprint.
//   steps[]    only steps with authority "pod-script" run here; "person" steps are reported, never done.
//   withheld[] writes the Pod deliberately does not make (e.g. a required ESP while the calc is incomplete).
//
// Order, all-or-nothing inside the entrypoint's one transaction:
//   1. Every target must resolve by UniqueId to the same element id.
//   2. Every target's live state must match what the capture observed, within tolerance. Any difference
//      is a hand edit (or another model): refuse with the full diff list and change nothing.
//   3. Run the pod-script steps (a rigid move of the listed elements together).
//   4. Read back every expected connector origin; a miss throws, which rolls the transaction back.
public sealed class ApplyHandoff : PeScriptContainer
{
    public override void Execute()
    {
        var h = Input["handoff"] as Newtonsoft.Json.Linq.JObject
                ?? Newtonsoft.Json.Linq.JObject.Parse(File.ReadAllText(PodFile("handoff/native-handoff.json")));
        if ((string)h["schema"] != "pe.fans-pod.native-handoff/1") throw new Exception("Not a Fans Pod handoff: " + (string)h["schema"]);
        var tolFt = (double)h["tolerance"]["pointFt"];
        var tolIn = (double)h["tolerance"]["sizeIn"];

        var diffs = new List<string>();
        var live = new Dictionary<long, Element>();
        foreach (var t in h["targets"])
        {
            var id = (long)t["elementId"];
            var uid = (string)t["uniqueId"];
            var e = doc.GetElement(uid);
            if (e == null) { diffs.Add($"{id}: UniqueId {uid} is not in this document"); continue; }
            if (e.Id.Value != id) { diffs.Add($"{id}: UniqueId {uid} is element {e.Id.Value} here"); continue; }
            live[id] = e;
            diffs.AddRange(Compare(e, t["expected"], tolFt, tolIn));
        }
        var title = (string)h["for"]["documentTitle"];
        if (diffs.Count > 0)
        {
            Result(new { outcome = "refused", reason = "the model differs from the capture the handoff was built on (a hand edit, or another model); nothing was changed",
                document = doc.Title, captureDocument = title, diffs });
            return;
        }

        var done = new List<object>();
        foreach (var s in h["steps"].Where(s => (string)s["authority"] == "pod-script"))
        {
            ThrowIfCancelled();
            if ((string)s["kind"] != "move") throw new Exception("Unknown pod-script step kind: " + (string)s["kind"]);
            var ids = s["elementIds"].Select(x => new ElementId((long)x)).ToList();
            var d = s["deltaFt"].Select(x => (double)x).ToArray();
            ElementTransformUtils.MoveElements(doc, ids, new XYZ(d[0], d[1], d[2]));
            doc.Regenerate();
            var readBack = new List<object>();
            foreach (var want in s["expectAfter"])
            {
                var key = ((string)want["connector"]).Split(':');
                var owner = doc.GetElement(new ElementId(long.Parse(key[0])));
                var c = Hvac(owner).FirstOrDefault(x => x.Id == int.Parse(key[1]))
                        ?? throw new Exception("Connector vanished after the move: " + (string)want["connector"]);
                var p = want["point"].Select(x => (double)x).ToArray();
                var off = c.Origin.DistanceTo(new XYZ(p[0], p[1], p[2]));
                if (off > tolFt) throw new Exception($"Read-back failed: {(string)want["connector"]} is {off * 12:0.###} in from where the handoff expected it");
                readBack.Add(new { connector = (string)want["connector"], offIn = Math.Round(off * 12, 4) });
            }
            done.Add(new { step = (string)s["id"], moved = ids.Select(i => i.Value), deltaFt = d, readBack });
        }
        Result(new {
            outcome = "applied", document = doc.Title, captureDocument = title, steps = done,
            notPerformed = h["steps"].Where(s => (string)s["authority"] != "pod-script").Select(s => new { step = (string)s["id"], authority = (string)s["authority"], why = (string)s["why"] }),
            withheld = h["withheld"]
        });
    }

    private static IEnumerable<Connector> Hvac(Element e) =>
        (e is FamilyInstance fi ? fi.MEPModel?.ConnectorManager : e is MEPCurve m ? m.ConnectorManager : null)?
            .Connectors.Cast<Connector>().Where(c => c.Domain == Domain.DomainHvac) ?? Enumerable.Empty<Connector>();

    private static XYZ P(Newtonsoft.Json.Linq.JToken a) => new XYZ((double)a[0], (double)a[1], (double)a[2]);

    /// What a hand edit changes: where the element is, where each HVAC connector is, its size, and whether it is joined.
    private static IEnumerable<string> Compare(Element e, Newtonsoft.Json.Linq.JToken x, double tolFt, double tolIn)
    {
        var id = e.Id.Value;
        if (x["point"] is Newtonsoft.Json.Linq.JArray pt && pt.Count == 3 && e.Location is LocationPoint lp && lp.Point.DistanceTo(P(pt)) > tolFt)
            yield return $"{id}: location moved {lp.Point.DistanceTo(P(pt)) * 12:0.###} in";
        if (x["polyline"] is Newtonsoft.Json.Linq.JArray poly && poly.Count >= 2 && e.Location is LocationCurve lc)
        {
            var (a, b) = (lc.Curve.GetEndPoint(0), lc.Curve.GetEndPoint(1));
            var (pa, pb) = (P(poly[0]), P(poly[poly.Count - 1]));
            var off = Math.Min(Math.Max(a.DistanceTo(pa), b.DistanceTo(pb)), Math.Max(a.DistanceTo(pb), b.DistanceTo(pa)));
            if (off > tolFt) yield return $"{id}: curve ends moved {off * 12:0.###} in";
        }
        var conns = Hvac(e).ToDictionary(c => c.Id);
        foreach (var c in x["connectors"])
        {
            var index = (int)c["index"];
            if (!conns.TryGetValue(index, out var lc2)) { yield return $"{id}:{index}: connector is gone"; continue; }
            var off = lc2.Origin.DistanceTo(P(c["point"]));
            if (off > tolFt) yield return $"{id}:{index}: connector moved {off * 12:0.###} in";
            if (lc2.Shape == ConnectorProfileType.Rectangular && c["widthIn"].Type != Newtonsoft.Json.Linq.JTokenType.Null)
            {
                if (Math.Abs(lc2.Width * 12 - (double)c["widthIn"]) > tolIn || Math.Abs(lc2.Height * 12 - (double)c["heightIn"]) > tolIn)
                    yield return $"{id}:{index}: size is {lc2.Width * 12:0.###}x{lc2.Height * 12:0.###}, captured {(double)c["widthIn"]:0.###}x{(double)c["heightIn"]:0.###}";
            }
            var wasJoined = c["connectedTo"].Type != Newtonsoft.Json.Linq.JTokenType.Null;
            if (lc2.IsConnected != wasJoined) yield return $"{id}:{index}: {(lc2.IsConnected ? "now joined" : "now open")}, captured {(wasJoined ? "joined to " + (string)c["connectedTo"] : "open")}";
        }
    }
}
