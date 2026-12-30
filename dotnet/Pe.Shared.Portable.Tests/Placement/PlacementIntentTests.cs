using Newtonsoft.Json;
using Newtonsoft.Json.Linq;
using Pe.Shared.RevitData.Placement;

namespace Pe.Shared.Portable.Tests.PlacementBuild;

public sealed class PlacementIntentTests {
    private static string Intent(string terminals) =>
        "{ \"name\": \"t\", \"level\": \"Level 1\", \"system\": \"Supply Air\", " +
        "\"trunk\": { \"ductType\": \"Rectangular Duct: Mitered Elbows / Taps\", \"size\": \"12x8\", \"elevationFt\": 9, \"from\": [0, 0], \"to\": [40, 0] }, " +
        "\"branches\": { \"sizeIn\": 8, \"terminals\": " + terminals + " } }";

    [Test]
    public void TerminalTokens_AreDecodedOnce_RefusingNonIntegers_AndTheExactSetIsCompared() {
        var mixed = Assert.Throws<PlacementIntentException>(() => PlacementIntent.Decode(Intent("[55, \"88\"]")),
            "a string terminal token is refused, never skipped while the solver reads it");
        Assert.That(mixed!.Message, Does.Contain("branches.terminals[1]"));

        foreach (var bad in new[] { "[55, 1.5]", "[55, null]", "[55, 0]", "[55, -3]", "[55, 55]", "[55, true]", "\"55\"", "{ \"a\": 55 }" })
            Assert.Throws<PlacementIntentException>(() => PlacementIntent.Decode(Intent(bad)), bad);

        var spec = PlacementIntent.Decode(Intent("[55, 88]"));
        Assert.That(spec.Terminals, Is.EqualTo(new long[] { 55, 88 }));
        Assert.That(PlacementBuildRules.ValidateExpectedTerminalsMatchTargets([55], spec.Terminals, "intent"),
            Does.Contain("[55]").And.Contain("[55, 88]"));
        Assert.That(PlacementBuildRules.ValidateExpectedTerminalsMatchTargets([88, 55], spec.Terminals, "intent"), Is.Null);
    }

    [Test]
    public void A_missing_size_or_elevation_is_refused_together_naming_where_each_comes_from() {
        static string Without(params string[] fields) {
            var root = JObject.Parse(Routed);
            foreach (var field in fields) root.SelectToken(field)!.Parent!.Remove();
            return root.ToString();
        }
        foreach (var bad in new[] { Without("trunk.size"), Routed.Replace("\"20x10\"", "null"), Routed.Replace("\"20x10\"", "\" \"") })
            Assert.That(Refused(bad), Does.StartWith("Missing trunk.size").And.Contain("Pea does not choose a duct size")
                .And.Contain("the person").And.Contain("duct-loss.result").And.Contain("op:settings.tiers.read").And.Not.Contain("elevationFt"));
        Assert.That(Refused(Without("branches.sizeIn")), Does.StartWith("Missing branches.sizeIn").And.Contain("Pea does not choose a duct size"));
        Assert.That(Refused(Without("trunk.elevationFt")), Does.StartWith("Missing trunk.elevationFt").And.Contain("Scout()").And.Not.Contain("duct size"));
        Assert.That(Refused(Without("trunk.size", "branches.sizeIn", "trunk.elevationFt")),
            Does.Contain("trunk.size").And.Contain("branches.sizeIn").And.Contain("trunk.elevationFt"));
        Assert.That(Refused("{ \"trunk\": { \"path\": { \"points\": [[0, 0, 10], [10, 0, 10]] } } }"),
            Does.StartWith("Missing trunk.size").And.Not.Contain("elevationFt"));

        var alone = JObject.Parse(Without("branches.sizeIn"));
        alone["branches"]!["terminals"] = new JArray();
        Assert.That(PlacementIntent.Decode(alone.ToString()).BranchSizeIn, Is.Null, "a trunk alone needs no branch size");
    }

    [TestCase("\"20x10\"", "\"<WxH in, sourced>\"", "trunk size '<WxH in, sourced>' unreadable")]
    [TestCase("\"elevationFt\": 11.5", "\"elevationFt\": \"<ft, sourced>\"", "trunk.elevationFt must be a number")]
    [TestCase("\"sizeIn\": 6", "\"sizeIn\": \"<in, sourced>\"", "branches.sizeIn must be a number")]
    public void A_placeholder_copied_from_the_skill_is_refused_by_name(string value, string placeholder, string why) =>
        Assert.That(Refused(Routed.Replace(value, placeholder)), Does.Contain(why));

    private static string PathIntent(string points = "[[0, 0, 10], [10, 0, 10], [10, 5, 10]]", string inPath = "", string inTrunk = "", string rest = "") =>
        "{ \"trunk\": { \"size\": \"22x10\", \"path\": { \"points\": " + points + inPath + " }" + inTrunk + " }" + rest + " }";

    private static string Refused(string json) =>
        Assert.Throws<PlacementIntentException>(() => PlacementIntent.Decode(json), json)!.Message;

    [Test]
    public void An_exact_path_decodes_with_its_optional_ends_and_no_warning() {
        var spec = PlacementIntent.Decode(PathIntent(inPath: ", \"from\": 123, \"to\": 456",
            rest: ", \"branches\": { \"terminals\": [] }, \"constraints\": { \"clearanceIn\": 2 }"));
        Assert.That(spec.Trunk.Path!.Points, Is.EqualTo(new double[][] { [0, 0, 10], [10, 0, 10], [10, 5, 10] }));
        Assert.That((spec.Trunk.Path.FromElementId, spec.Trunk.Path.ToElementId), Is.EqualTo((123L, 456L)));
        Assert.That(spec.Warnings, Is.Empty);

        var open = PlacementIntent.Decode(PathIntent()).Trunk.Path!;
        Assert.That((open.FromElementId, open.ToElementId), Is.EqualTo(((long?)null, (long?)null)));
        Assert.That(PlacementIntent.Decode(Intent("[]")).Trunk.Path, Is.Null);
    }

    [Test]
    public void A_slightly_uneven_path_is_flattened_to_its_first_point_and_a_sloped_one_is_refused() {
        var spec = PlacementIntent.Decode(PathIntent("[[0, 0, 10], [10, 0, 10.0000009], [10, 5, 9.9999991]]"));
        Assert.That(spec.Trunk.Path!.Points.Select(p => p[2]), Is.All.EqualTo(10d));
        Assert.That(Refused(PathIntent("[[0, 0, 10], [10, 0, 10], [10, 5, 10.00001]]")), Does.Contain("one elevation").And.Contain("points[2]"));
    }

    [Test]
    public void A_path_needs_2_to_256_distinct_points_of_three_finite_numbers() {
        static string Run(int count) => "[" + string.Join(", ", Enumerable.Range(0, count).Select(i => $"[{i}, 0, 10]")) + "]";
        Assert.That(PlacementIntent.Decode(PathIntent(Run(2))).Trunk.Path!.Points, Has.Length.EqualTo(2));
        Assert.That(PlacementIntent.Decode(PathIntent(Run(256))).Trunk.Path!.Points, Has.Length.EqualTo(256));
        foreach (var bad in new[] { "null", "7", "{}", "[]", Run(1), Run(257) })
            Assert.That(Refused(PathIntent(bad)), Does.Contain("trunk.path.points must hold 2 to 256 points"), bad);
        foreach (var bad in new[] { "[10, 0]", "[10, 0, 10, 0]", "[10, \"0\", 10]", "[10, null, 10]", "[NaN, 0, 10]", "[10, Infinity, 10]", "[10, 0, -Infinity]", "5" })
            Assert.That(Refused(PathIntent($"[[0, 0, 10], {bad}]")), Does.Contain("trunk.path.points[1]"), bad);
        Assert.That(PlacementIntent.Decode(PathIntent("[[0, 0, 10], [1" + new string('0', 30) + ", 0, 10]]")).Trunk.Path!.Points[1][0], Is.EqualTo(1e30).Within(1e-9).Percent);
        Assert.That(Refused(PathIntent("[[0, 0, 10], [5, 0, 10], [0, 0, 10]]")), Does.Contain("same point twice"));
        Assert.That(Refused("{ \"trunk\": { \"path\": [[0, 0, 10], [5, 0, 10]] } }"), Does.Contain("trunk.path must be"));
    }

    [TestCase(", \"from\": [0, 0]", "", "trunk.from")]
    [TestCase(", \"to\": { \"element\": 5 }", "", "trunk.to")]
    [TestCase(", \"elevationFt\": 9", "", "trunk.elevationFt")]
    [TestCase(", \"ElevationFt\": 9", "", "trunk.elevationFt")]
    [TestCase("", ", \"constraints\": { \"maxBends\": 8 }", "constraints.maxBends")]
    [TestCase("", ", \"branches\": { \"terminals\": [55] }", "branches.terminals")]
    [TestCase("", ", \"branches\": { \"terminals\": \"55\" }", "branches.terminals")]
    public void A_field_the_path_replaces_is_refused_by_name(string inTrunk, string rest, string field) =>
        Assert.That(Refused(PathIntent(inTrunk: inTrunk, rest: rest)), Does.Contain("Remove " + field));

    [Test]
    public void A_path_beside_from_and_to_never_routes_its_own_way() {
        foreach (var name in new[] { "path", "Path" })
            Assert.That(Refused("{ \"trunk\": { \"from\": [0, 0], \"to\": [20, 0], \"" + name + "\": { \"points\": [[0, 0, 10], [20, 0, 10]] } } }"),
                Does.Contain("Remove trunk.from, trunk.to"));
    }

    [Test]
    public void A_path_end_must_be_a_positive_element_id() {
        foreach (var bad in new[] { "0", "-4", "1.5", "\"7\"", "[0, 0]", "1" + new string('0', 30) })
            foreach (var end in new[] { "from", "to" })
                Assert.That(Refused(PathIntent(inPath: $", \"{end}\": {bad}")), Does.Contain($"trunk.path.{end}"), bad);
        Assert.That(PlacementIntent.Decode(PathIntent(inPath: ", \"start\": 7")).Warnings, Has.One.Contains("trunk.path.start"));
    }

    private const string Routed = """
        { "name": "case", "level": "Level 2", "system": "Return Air",
          "trunk": { "ductType": "Trunk Type", "size": "20x10", "elevationFt": 11.5, "from": [1, 2], "to": { "element": 77 } },
          "branches": { "ductType": "Branch Type", "sizeIn": 6, "terminals": [55, 88], "connect": false },
          "constraints": { "clearanceIn": 4, "maxBends": 3, "gridFt": 0.25, "keepOut": [{ "name": "shaft", "min": [5, 6], "max": [7, 8] }] } }
        """;

    private const string Exact = """
        { "trunk": { "size": "22x10", "path": { "points": [[0, 0, 10], [10, 0, 10]], "from": 123, "to": 456 } } }
        """;

    private static JToken Renamed(JToken token, Func<JProperty, string> rename) => token switch {
        JObject obj => new JObject(obj.Properties().Select(p => new JProperty(rename(p), Renamed(p.Value, rename)))),
        JArray array => new JArray(array.Select(value => Renamed(value, rename))),
        _ => token.DeepClone()
    };

    private static string Read(JToken intent) {
        try { return JsonConvert.SerializeObject(PlacementIntent.Decode(intent.ToString())); }
        catch (PlacementIntentException ex) { return ex.Message; }
    }

    [TestCase(Routed)]
    [TestCase(Exact)]
    public void Every_field_is_read_in_any_letter_case_alone_and_together(string intent) {
        var root = JObject.Parse(intent);
        Assert.That(PlacementIntent.Decode(intent).Warnings, Is.Empty);
        var documented = Read(root);
        var lost = root.Descendants().OfType<JProperty>().Select(p => p.Path)
            .Where(path => Read(Renamed(root, p => p.Path == path ? p.Name.ToUpperInvariant() : p.Name)) != documented);
        Assert.That(string.Join(" ", lost), Is.Empty, "fields lost when only their letter case changes");
        Assert.That(Read(Renamed(root, p => p.Name.ToUpperInvariant())), Is.EqualTo(documented));
        Assert.That(Read(Renamed(root, p => char.ToUpperInvariant(p.Name[0]) + p.Name[1..])), Is.EqualTo(documented));
    }

    [Test]
    public void A_field_given_twice_in_different_case_is_refused_naming_both() {
        foreach (var intent in new[] { Routed, Exact })
            foreach (var field in JObject.Parse(intent).Descendants().OfType<JProperty>().Select(p => p.Path)) {
                var twice = JObject.Parse(intent);
                var first = (JProperty)twice.SelectToken(field)!.Parent!;
                var second = new JProperty(first.Name.ToUpperInvariant(), first.Value.DeepClone());
                first.AddAfterSelf(second);
                Assert.That(Refused(twice.ToString()), Does.Contain(first.Path).And.Contain(second.Path));
            }
    }

    [Test]
    public void An_unknown_field_still_warns_and_a_null_list_is_still_refused_in_any_case() {
        Assert.That(PlacementIntent.Decode(Routed.Replace("clearanceIn", "clearence")).Warnings, Has.One.Contains("constraints.clearence"));
        Assert.That(PlacementIntent.Decode("{ \"Trunk\": { \"Size\": \"20x10\", \"ElevationFt\": 11, \"From\": [0, 0], \"To\": [9, 0], \"Colour\": 1 } }").Warnings, Has.One.Contains("trunk.Colour"));
        foreach (var name in new[] { "terminals", "Terminals" })
            Assert.That(Refused(Intent("null").Replace("terminals", name)), Does.Contain("branches.terminals must be an array"));
        foreach (var name in new[] { "keepOut", "KeepOut" })
            Assert.That(Refused(Routed.Replace("\"keepOut\": [", $"\"{name}\": null, \"x\": [")), Does.Contain("constraints.keepOut must be an array"));
    }

    [TestCase("\"level\": \"Level 2\"", "\"level\": \"Level 1\", \"level\": \"Level 2\"", "level")]
    [TestCase("\"size\": \"20x10\"", "\"size\": \"20x10\", \"size\": \"30x10\"", "trunk.size")]
    [TestCase("\"max\": [7, 8]", "\"max\": [7, 8], \"max\": [9, 9]", "constraints.keepOut[0].max")]
    public void A_field_given_twice_in_the_same_case_is_refused_by_name(string once, string twice, string field) =>
        Assert.That(Refused(Routed.Replace(once, twice)), Does.Contain(field).And.Contain("twice").And.Not.Contain("not valid JSON"));

    [Test]
    public void An_unknown_field_in_a_keep_out_box_or_an_element_point_warns() {
        Assert.That(PlacementIntent.Decode(Routed.Replace("\"max\": [7, 8]", "\"max\": [7, 8], \"height\": 3")).Warnings,
            Is.EqualTo(new[] { "constraints.keepOut[0].height: unknown field ignored (known: name,min,max)" }));
        var ends = Routed.Replace("\"from\": [1, 2]", "\"from\": { \"element\": 76, \"port\": 1 }").Replace("\"element\": 77", "\"element\": 77, \"side\": 2");
        Assert.That(PlacementIntent.Decode(ends).Warnings, Is.EqualTo(new[] {
            "trunk.from.port: unknown field ignored (known: element)", "trunk.to.side: unknown field ignored (known: element)" }));
        Assert.That(PlacementIntent.Decode(Routed).Warnings, Is.Empty);
    }
}
