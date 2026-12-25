using Pe.Shared.RevitData.Placement;

namespace Pe.Shared.Portable.Tests.PlacementBuild;

public sealed class PlacementIntentTests {
    private static string Intent(string terminals) =>
        "{ \"name\": \"t\", \"level\": \"Level 1\", \"system\": \"Supply Air\", " +
        "\"trunk\": { \"ductType\": \"Rectangular Duct: Mitered Elbows / Taps\", \"size\": \"12x8\", \"elevationFt\": 9, \"from\": [0, 0], \"to\": [40, 0] }, " +
        "\"branches\": { \"terminals\": " + terminals + " } }";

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
}
