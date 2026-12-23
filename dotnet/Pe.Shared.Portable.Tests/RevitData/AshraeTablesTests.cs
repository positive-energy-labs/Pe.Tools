using NUnit.Framework;
using Pe.Shared.RevitData.Ducts;
using System.Runtime.CompilerServices;

namespace Pe.Shared.Tests.RevitData;

[TestFixture]
public sealed class AshraeTablesTests {
    private static string Folder([CallerFilePath] string source = "") =>
        Path.Combine(Path.GetDirectoryName(source)!, "Fixtures", "MadeUpDuctTables");

    private static IReadOnlyList<double> Values(AshraeGrid g) => (IReadOnlyList<double>)g.Grid;
    private static IReadOnlyList<IReadOnlyList<double>> Rows(AshraeGrid g) => (IReadOnlyList<IReadOnlyList<double>>)g.Grid;

    [Test]
    public void One_d_table_reads_diameters_from_the_inch_mm_row() {
        var data = AshraeTables.Read(Folder(), ["cd3-2", "XX9-9"]);

        var co = data.Tables["CD3-2"]["Co"];
        Assert.That(co.Title, Is.EqualTo("CD3-2  Elbow with made-up values"));
        Assert.That(co.XLabel, Is.EqualTo("D, in.(mm)"));
        Assert.That(co.X, Is.EqualTo(new double[] { 3, 4, 5, 6, 7, 8, 9, 10 }));
        Assert.That(co.Y, Is.Null);
        Assert.That(Values(co), Is.EqualTo(new[] { 0.36, 0.34, 0.32, 0.3, 0.28, 0.26, 0.24, 0.24 }));
        Assert.That(data.Missing, Is.EqualTo(new[] { "XX9-9" }));
    }

    [Test]
    public void Two_d_table_keeps_each_result_block_with_its_axes() {
        var sd59 = AshraeTables.Read(Folder(), ["SD5-9"]).Tables["SD5-9"];

        Assert.That(sd59.Keys, Is.EquivalentTo(new[] { "Cb", "Cs" }));
        var cb = sd59["Cb"];
        Assert.That((cb.XLabel, cb.YLabel), Is.EqualTo(("Qb/Qc", "Ab/Ac")));
        Assert.That(cb.X, Is.EqualTo(new[] { 0.1, 0.5, 1.0 }));
        Assert.That(cb.Y, Is.EqualTo(new[] { 0.1, 0.5, 1.0 }));
        Assert.That(Rows(cb), Is.EqualTo(new double[][] { [2, 30, 400], [50, 2.5, 3], [600, 7, 2.75] }));
        Assert.That(sd59["Cs"].XLabel, Is.EqualTo("Qs/Qc"));
        Assert.That(Rows(sd59["Cs"])[1][2], Is.EqualTo(1.6));
        var wire = Newtonsoft.Json.JsonConvert.SerializeObject(cb);
        Assert.That(wire, Does.Contain("\"Grid\":[[2.0,30.0,"), "2-D grid is number[][] on the wire");
    }

    private static IReadOnlyList<IReadOnlyList<IReadOnlyList<double>?>> Slices(AshraeGrid g) =>
        (IReadOnlyList<IReadOnlyList<IReadOnlyList<double>?>>)g.Grid;

    [Test]
    public void Three_axis_table_reads_one_slice_per_outer_value_and_null_where_a_slice_prints_no_row() {
        var er51 = AshraeTables.Read(Folder(), ["ER5-1"]).Tables["ER5-1"];

        Assert.That(er51.Keys, Is.EquivalentTo(new[] { "Cb", "Cs" }));
        var cb = er51["Cb"];
        Assert.That((cb.XLabel, cb.YLabel, cb.ZLabel), Is.EqualTo(("Qb/Qc", "Ab/Ac", "As/Ac")));
        Assert.That(cb.Z, Is.EqualTo(new[] { 0.5, 1.0 }));
        Assert.That(cb.Y, Is.EqualTo(new[] { 0.25, 0.5, 1.0 }));
        Assert.That(Slices(cb)[0][0], Is.Null, "As/Ac 0.5 prints no Ab/Ac 0.25 row");
        Assert.That(Slices(cb)[0][1], Is.EqualTo(new[] { -700, -7, 0.7 }));
        Assert.That(Slices(cb)[1][0], Is.EqualTo(new[] { -100, -1, 0.1 }));
        Assert.That(Slices(er51["Cs"])[1][1]![2], Is.EqualTo(0.5));
        var wire = Newtonsoft.Json.JsonConvert.SerializeObject(cb);
        Assert.That(wire, Does.Contain("\"Grid\":[[null,[-700.0,"), "3-axis grid is (number[] | null)[][] on the wire");
        Assert.That(wire, Does.Contain("\"ZLabel\":\"As/Ac\""));
    }

    [Test]
    public void Reads_repeated_blocks_through_run_together_columns_a_split_minus_sign_and_a_letter_for_zero() {
        var ed53 = AshraeTables.Read(Folder(), ["ED5-3"]).Tables["ED5-3"];

        Assert.That(ed53.Keys, Is.EquivalentTo(new[] { "Cb", "Cs", "Cb#2", "Cs#2" }));
        Assert.That(ed53["Cb"].Title, Does.Contain("Dc < or = 10 inches"));
        Assert.That(ed53["Cb#2"].Title, Does.Contain("Dc > 10 inches"));
        Assert.That(Slices(ed53["Cb"])[0][1], Is.EqualTo(new[] { -2222222, -22222.22, 0.22 }));
        Assert.That(Slices(ed53["Cs"])[0][1]![0], Is.EqualTo(-5555));
        Assert.That(ed53["Cb#2"].Y, Is.EqualTo(new[] { 0.01, 1.0 }));
        Assert.That(Slices(ed53["Cb#2"])[0][0]![0], Is.EqualTo(-6.1));
        Assert.That(Slices(ed53["Cs#2"])[0][1], Is.Null);
    }

    [Test]
    public void Bullhead_tables_read_two_d_rectangular_and_triangular_three_d_round_and_a_spilled_row_refuses() {
        var data = AshraeTables.Read(Folder(), ["ER5-5", "ED5-4", "ED5-5"]);

        var er55 = data.Tables["ER5-5"]["Cb1"];
        Assert.That((er55.XLabel, er55.YLabel, er55.Z), Is.EqualTo(("Qb1/Qc", "Ab1/Ac", (IReadOnlyList<double>?)null)));
        Assert.That(Rows(er55)[1][2], Is.EqualTo(1.8));
        var ed54 = data.Tables["ED5-4"]["Cb1"];
        Assert.That(ed54.ZLabel, Is.EqualTo("Ab1/Ac"));
        Assert.That(Slices(ed54).Select(s => s.Count(r => r is not null)), Is.EqualTo(new[] { 1, 2, 3 }));
        Assert.That(Slices(ed54)[1][1], Is.EqualTo(new[] { 8.7, 8.8, 8.9 }));
        Assert.That(data.Unsupported["ED5-5"], Is.EqualTo("Cb1: Ab1/Ac 0.1, Ab2/Ac 0.5 has 4 values for 3 columns"));
    }

    [Test]
    public void Constant_table_is_one_value_with_no_axis() {
        var co = AshraeTables.Read(Folder(), ["CR3-10"]).Tables["CR3-10"]["Co"];

        Assert.That(co.X, Is.Empty);
        Assert.That(Values(co).Single(), Is.EqualTo(0.33));
        Assert.That(Newtonsoft.Json.JsonConvert.SerializeObject(co), Does.Contain("\"Grid\":[0.33]"), "1-D grid is number[] on the wire");
    }

    [Test]
    public void No_table_parses_to_no_results_and_a_missing_folder_throws() {
        Assert.That(AshraeTables.Parse("CD11-1  No table\r\n"), Is.Empty);
        Assert.Throws<DirectoryNotFoundException>(() => AshraeTables.Read(Path.Combine(Folder(), "nope"), ["CD3-2"]));
    }

    [Test]
    public void Every_installed_table_parses() {
        var folder = AshraeTables.DefaultFolder;
        if (!Directory.Exists(folder)) Assert.Ignore($"no Revit ASHRAE tables at {folder}");
        var ids = Directory.GetFiles(folder, "*.tbl").Select(Path.GetFileNameWithoutExtension).ToList();
        var data = AshraeTables.Read(folder, ids!);

        var bad = data.Tables
            .Where(t => !File.ReadAllText(Path.Combine(folder, t.Key + ".tbl")).Contains("No table"))
            .Where(t => t.Value.Count == 0 || t.Value.Values.Any(g => g.Z is { } z
                ? g.Y is not { } ys || Slices(g).Count != z.Count || Slices(g).Any(s => s.Count != ys.Count
                    || s.All(r => r is null) || s.Any(r => r is not null && r.Count != g.X.Count))
                : g.Y is { } y
                ? Rows(g).Count != y.Count || Rows(g).Any(r => r.Count != g.X.Count)
                : Values(g).Count == 0 || (g.X.Count > 0 && Values(g).Count != g.X.Count)))
            .Select(t => t.Key)
            .ToList();
        Assert.That(bad, Is.Empty);
        string[] used = ["CD3-2", "CD3-12", "CD3-21", "SD4-1", "SD4-2", "SR4-3", "SD5-9", "CD9-1", "ER5-1", "ER5-2", "ER5-5", "ED5-3", "ED5-4"];
        Assert.That(used.Where(id => !data.Tables.ContainsKey(id) || data.Tables[id].Count == 0), Is.Empty,
            string.Join("; ", data.Unsupported.Select(kv => kv.Key + " " + kv.Value)));
        TestContext.WriteLine($"{data.Tables.Count} parsed, {data.Unsupported.Count} unsupported: {string.Join(", ", data.Unsupported.Keys)}");
    }
}
