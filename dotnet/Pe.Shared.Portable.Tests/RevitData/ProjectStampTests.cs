using Newtonsoft.Json.Linq;
using Pe.Shared.RevitData.Serialization;

namespace Pe.Shared.Portable.Tests.RevitData;

[TestFixture]
public sealed class ProjectStampTests {
    private const string Home = "Projects/2026-014 Project A";
    private const string Central = @"\\server\projects\project-a\central.rvt";

    [Test]
    public void A_stamp_round_trips_through_its_blob_and_names_a_copys_source_set() {
        var source = ProjectStamp.MintSet();
        var stamp = ProjectStamp.Create(Home, ProjectStamp.MintSet(), Central, source).Stamp!;
        var read = ProjectStamp.Read(OwnerBlob.Decode(ProjectStamp.Owner, OwnerBlob.Encode(ProjectStamp.Owner, stamp.ToData()))).OrThrow()!;

        Assert.Multiple(() => {
            Assert.That(read, Is.EqualTo(stamp));
            Assert.That(read.From, Is.EqualTo(source));
            Assert.That(read.Set, Has.Length.EqualTo(32).And.Not.EqualTo(source));
            Assert.That(ProjectStamp.Create(Home, ProjectStamp.MintSet(), Central).Stamp!.ToData()["from"]!.Type, Is.EqualTo(JTokenType.Null));
        });
    }

    [Test]
    public void A_path_is_refused_as_a_decision_set_and_a_copy_cannot_start_from_itself() {
        var set = ProjectStamp.MintSet();
        Assert.Multiple(() => {
            Assert.That(ProjectStamp.Create(Home, Central, Central).Stamp, Is.Null);
            Assert.That(ProjectStamp.Create(Home, set.ToUpperInvariant(), Central).Stamp, Is.Null);
            Assert.That(ProjectStamp.Create(Home, set, Central, set).Stamp, Is.Null);
            Assert.That(ProjectStamp.Create(Home, set, " ").Stamp, Is.Null);
            Assert.That(ProjectStamp.Create(@"C:\Projects", set, Central).Stamp, Is.Null);
            Assert.That(ProjectStamp.FromData(new JObject { ["path"] = Home }).Stamp, Is.Null);
        });
    }

    [Test]
    public void Version_one_and_version_two_refuse_each_other_and_only_the_older_build_is_told_to_update() {
        var one = OwnerBlob.Encode(ProjectHomePointer.Owner, ProjectHomePointer.Create(Home).Pointer!.ToData());
        var two = OwnerBlob.Encode(ProjectStamp.Owner, ProjectStamp.Create(Home, ProjectStamp.MintSet(), Central).Stamp!.ToData());
        var oldBuild = OwnerBlob.Decode(ProjectHomePointer.Owner, two);
        var newBuild = OwnerBlob.Decode(ProjectStamp.Owner, one);

        Assert.Multiple(() => {
            Assert.That(oldBuild.Status, Is.EqualTo(OwnerBlobStatus.UnknownVersion));
            Assert.That(oldBuild.Newer, Is.True);
            Assert.That(newBuild.Status, Is.EqualTo(OwnerBlobStatus.UnknownVersion));
            Assert.That(newBuild.Newer, Is.False);
            Assert.That(ProjectHomePointer.Read(OwnerBlob.Decode(ProjectHomePointer.Owner, one)).Value!.Path, Is.EqualTo(Home));
        });
    }
}
