using System.Diagnostics;
using System.Runtime.InteropServices.JavaScript;
using Lab.Engine;
using Newtonsoft.Json;
using Newtonsoft.Json.Linq;
using Newtonsoft.Json.Serialization;
using Pe.Shared.RevitData.Ducts;
using Pe.Shared.RevitData.Serialization;

Console.WriteLine("lab wasm ready");

public static partial class LabWasm {
    private static readonly JsonSerializerSettings Out = new() { ContractResolver = new DefaultContractResolver { NamingStrategy = new CamelCaseNamingStrategy() } };

    /// <summary>Boundary 2's ducts op, in the tab: real DuctHealth classifies at 3 and 4 in; Kernel walks, prices, diffs.</summary>
    [JSExport]
    public static string Ducts(string fixtureJson) {
        var sw = Stopwatch.StartNew();
        var input = JsonSerializer.Create(RevitDataJson.CreateSerializerSettings());
        var snap = JObject.Parse(fixtureJson);
        var nodes = snap["nodes"]!.ToObject<List<DuctNode>>(input)!;
        var segments = snap["segments"]!.ToObject<List<DuctSegment>>(input)!;
        var byId = Kernel.Elements(nodes, segments);
        var results = new[] { 3.0, 4.0 }.Select(gap => {
            var issues = DuctHealth.Assess(nodes, segments, new DuctHealthTolerances(Rules.CandidateBoxIn, gap));
            var near = issues.Where(i => i.Kind == DuctIssueKind.OpenEnd && i.Near is not null && i.Connector is not null)
                .ToDictionary(i => Kernel.Key(i.ElementId, i.Connector!.Value),
                    i => (IReadOnlyList<RawNear>)i.Near!.Ports.Select(p => new RawNear(p.ElementId, p.Connector, p.GapIn, p.FacingDot)).ToList());
            return Kernel.Run(byId, near, 6034271, 1, RuleSet.Compiled(gap));
        }).ToList();
        return JsonConvert.SerializeObject(new { results, diff = Kernel.Compare(results[0], results[1]), ms = sw.Elapsed.TotalMilliseconds }, Out);
    }

    /// <summary>The spatial op, in the tab: decode the plenum, build the real Pe.Space Bvh, run the 501 clearance probes.</summary>
    [JSExport]
    public static string SpaceRun(byte[] plenum) {
        var sw = Stopwatch.StartNew();
        var p = Space.Decode(plenum);
        var ix = Space.Build(p);
        var a = Space.Query(ix, p);
        var sb = new System.Text.StringBuilder();
        for (var i = 0; i < a.Prim.Length; i++) sb.Append(a.Prim[i]).Append(':').Append(a.Distance[i].ToString("F9")).Append(';');
        var digest = Convert.ToHexString(System.Security.Cryptography.SHA256.HashData(System.Text.Encoding.UTF8.GetBytes(sb.ToString()))).ToLowerInvariant()[..16];
        return JsonConvert.SerializeObject(new { buildMs = ix.BuildMs, queryMs = a.QueryMs, hits = a.Hits, examined = a.Examined, digest, ms = sw.Elapsed.TotalMilliseconds }, Out);
    }
}
