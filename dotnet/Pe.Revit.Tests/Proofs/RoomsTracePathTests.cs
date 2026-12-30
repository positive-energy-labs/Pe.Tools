using Pe.Revit.Rooms;
using System.IO;
using Pe.Revit.Takeoff;
using Pe.Shared.Product;
using Pe.Shared.RevitData.Takeoffs;

namespace Pe.Revit.Tests;

public sealed class RoomsTracePathTests
{
    private const int LongestRoot = 96;

    [Test]
    public void Partition_trace_and_originals_fit_below_the_installed_folder_of_the_longest_user_name(UIApplication ui)
    {
        using var homes = HomeDoor.Enter("test", ["regionRecord", "takeoffRegistry", "partitionEnclosure", "runTraces"]);
        var installed = Path.Combine(@"C:\Users", new string('u', 20), "AppData", "Local",
            ProductIdentity.VendorName, ProductIdentity.ProductName, ProductPathNames.StateDirectoryName, "rooms");
        Assert.That(installed, Has.Length.LessThanOrEqualTo(LongestRoot));
        var root = Path.Combine(Path.GetTempPath(), Guid.NewGuid().ToString("N").Substring(0, 8)).PadRight(LongestRoot, 'r');
        Assert.That(root, Has.Length.EqualTo(LongestRoot));
        var doc = RevitFamilyFixtureHarness.CreateProjectDocument(ui.Application);
        var previousTraceRoot = RoomsRunTraces.RootOverride.Value;
        RoomsRunTraces.RootOverride.Value = root;
        try
        {
            string viewId;
            RoomsDrawResult zone;
            using (var tx = new Transaction(doc, "Draw a zoning region"))
            {
                _ = tx.Start();
                var level = Level.Create(doc, 0);
                var planType = new FilteredElementCollector(doc).OfClass(typeof(ViewFamilyType))
                    .Cast<ViewFamilyType>().First(type => type.ViewFamily == ViewFamily.FloorPlan);
                viewId = ViewPlan.Create(doc, planType.Id, level.Id).UniqueId;
                zone = RoomRegions.Draw(doc, new(viewId, [[[0, 0], [30, 0], [30, 30], [0, 30]]], Role: "zone"));
                Assert.That(tx.Commit(), Is.EqualTo(TransactionStatus.Committed));
            }

            var partition = RoomRegions.Partition(doc, new(viewId));
            var trace = RoomRegions.Trace(doc, new(viewId, partition.RunId));
            Assert.That(trace.Zones.Single().ZoneUniqueId, Is.EqualTo(zone.UniqueId));
            Assert.That(trace.MissingOriginals, Is.Empty);

            var record = RoomsRegionRecord.Read(doc).OrThrow()!;
            var digest = record.Regions.Values.Select(row => row.Provenance.OriginalTrace).First(value => value != null)!;
            var original = Path.Combine(root, RoomsRunTraces.Hash(record.TraceId), "originals", digest + ".json");
            var json = File.ReadAllText(original);
            Assert.That(RoomsRunTraces.Hash(json), Is.EqualTo(digest));

            File.WriteAllText(original, "damaged");
            Assert.That(RoomsRunTraces.KeepOriginal(root, record.TraceId, json), Is.EqualTo(digest));
            Assert.That(File.ReadAllText(original), Is.EqualTo(json));
            Assert.That(Directory.GetFiles(Path.GetDirectoryName(original)!, digest + ".json.damaged-*"), Has.Length.EqualTo(1));
        }
        finally
        {
            RoomsRunTraces.RootOverride.Value = previousTraceRoot;
            RevitFamilyFixtureHarness.CloseDocument(doc);
            if (Directory.Exists(root)) Directory.Delete(root, true);
        }
    }
}
