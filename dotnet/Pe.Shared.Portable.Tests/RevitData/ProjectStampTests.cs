using System.Runtime.CompilerServices;
using Newtonsoft.Json;
using Newtonsoft.Json.Linq;
using Pe.Shared.RevitData;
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

    private static ProjectHomeGetData Report(string raw, string? central) =>
        ProjectStamp.Report(OwnerBlob.Decode(ProjectStamp.Owner, raw), central, "kp");

    [Test]
    public void A_version_one_stamp_reports_rebind_with_its_path_and_is_never_null_or_bound() {
        var one = OwnerBlob.Encode(ProjectHomePointer.Owner, ProjectHomePointer.Create(Home).Pointer!.ToData());

        Assert.Multiple(() => {
            Assert.That(Report(one, Central), Is.EqualTo(new ProjectHomeGetData("rebind", Home, null, null, "kp")));
            Assert.That(ProjectStamp.Report(OwnerBlob.Decode(ProjectStamp.Owner, null), Central, null),
                Is.EqualTo(new ProjectHomeGetData("unbound", null, null, null, "")));
        });
    }

    private static string HostSample([CallerFilePath] string source = "") =>
        Path.GetFullPath(Path.Combine(Path.GetDirectoryName(source)!, "..", "..", "..",
            "ts", "packages", "host-contracts", "src", "fixtures", "project-home-answers.json"));

    [Test]
    public void The_answers_Revit_sends_are_the_sample_the_Host_tests_read() {
        const string elsewhere = @"\\server\share\Copies\Clinic.rvt";
        var original = new string('a', 32);
        string Stamped(string set, string? from = null) =>
            OwnerBlob.Encode(ProjectStamp.Owner, ProjectStamp.Create("Projects/clinic", set, Central, from).Stamp!.ToData());
        ProjectHomeGetData Answer(string? raw, string central) =>
            ProjectStamp.Report(OwnerBlob.Decode(ProjectStamp.Owner, raw), central, "ana@firm");
        var answers = new Dictionary<string, ProjectHomeGetData> {
            ["unbound"] = Answer(null, Central),
            ["rebind"] = Answer(OwnerBlob.Encode(ProjectHomePointer.Owner, ProjectHomePointer.Create("Projects/clinic").Pointer!.ToData()), Central),
            ["bound"] = Answer(Stamped(original), Central),
            ["movedOrCopy"] = Answer(Stamped(original), elsewhere),
            ["copied"] = Answer(Stamped(new string('b', 32), original), Central)
        };

        Assert.That(JsonConvert.SerializeObject(answers, Formatting.Indented, RevitDataJson.Wire),
            Is.EqualTo(File.ReadAllText(HostSample()).ReplaceLineEndings().TrimEnd()));
    }

    [Test]
    public void A_stamp_read_where_it_was_stamped_is_bound_and_elsewhere_asks_moved_or_copy() {
        var stamp = ProjectStamp.Create(Home, ProjectStamp.MintSet(), Central).Stamp!;
        var raw = OwnerBlob.Encode(ProjectStamp.Owner, stamp.ToData());

        Assert.Multiple(() => {
            Assert.That(Report(raw, Central), Is.EqualTo(new ProjectHomeGetData("bound", Home, stamp.Set, null, "kp")));
            Assert.That(Report(raw, null).State, Is.EqualTo("bound"), "an unsaved or detached model gives no evidence, so nothing is asked");
            Assert.That(Report(raw, @"\\server\share\Copies\Clinic.rvt"), Is.EqualTo(new ProjectHomeGetData("moved-or-copy", Home, stamp.Set, null, "kp")));
        });
    }

    [TestCase(@"\\fs01\Projects\2026\Clinic.rvt", @"\\FS01.firm.local\projects\2026\clinic.rvt", true, TestName = "the same share by another server name")]
    [TestCase(@"\\fs01\Projects\2026\Clinic.rvt", @"P:\2026\Clinic.rvt", true, TestName = "UNC and a drive mapped to the share")]
    [TestCase(@"\\fs01\Projects\2026\Clinic.rvt", @"R:\Clinic.rvt", true, TestName = "UNC and a drive mapped deep")]
    [TestCase(@"G:\Shared drives\Team\2026\Clinic.rvt", @"H:/Shared drives/Team/2026/Clinic.rvt", true, TestName = "another Drive letter")]
    [TestCase(@"P:\2026\Clinic.rvt", @"P:\2026\Clinic.rvt", true, TestName = "the same path")]
    [TestCase(@"P:\2026\Clinic.rvt", @"P:\Archive\2026\Clinic.rvt", false, TestName = "a deeper folder on the same drive letter")]
    [TestCase(@"\\fs01\Projects\2026\Clinic.rvt", @"\\fs01\Projects\Archive\2026\Clinic.rvt", false, TestName = "another folder on the same share")]
    [TestCase(@"\\fs01\Projects\2026\Clinic.rvt", @"P:\2026\Clinic option B.rvt", false, TestName = "another file name")]
    [TestCase(@"P:\2026\Clinic.rvt", @"Q:\2027\Clinic.rvt", false, TestName = "another folder by another letter")]
    [TestCase("cloud:0f8fad5bd9cb469fa16570867728950e", "CLOUD:0F8FAD5BD9CB469FA16570867728950E", true, TestName = "the same cloud model")]
    [TestCase("cloud:0f8fad5bd9cb469fa16570867728950e", "cloud:7c9e6679742540de944be07fc1f90ae7", false, TestName = "a cloud Save As")]
    [TestCase(@"P:\2026\Clinic.rvt", "cloud:0f8fad5bd9cb469fa16570867728950e", false, TestName = "a file central published to the cloud")]
    [TestCase(@"P:\2026\Clinic.rvt", @"Q:\Backup\2026\Clinic.rvt", true, TestName = "blind spot: a folder copy whose tail matches by another letter")]
    public void The_same_central_is_decided_by_where_the_paths_end_not_by_their_text(string stamped, string open, bool same) =>
        Assert.That(ProjectStamp.SameCentral(stamped, open), Is.EqualTo(same));

    [Test]
    public void Moved_keeps_the_set_copy_mints_one_naming_its_source_and_no_question_refuses_both() {
        var stamp = ProjectStamp.Create(Home, ProjectStamp.MintSet(), Central).Stamp!;
        const string elsewhere = @"\\server\share\Copies\Clinic.rvt";
        var moved = stamp.Answer("moved", elsewhere).Stamp!;
        var copy = stamp.Answer("copy", elsewhere).Stamp!;

        Assert.Multiple(() => {
            Assert.That((moved.Path, moved.Set, moved.Central, moved.From), Is.EqualTo((Home, stamp.Set, elsewhere, (string?)null)));
            Assert.That((copy.Path, copy.Central, copy.From), Is.EqualTo((Home, elsewhere, stamp.Set)));
            Assert.That(copy.Set, Is.Not.EqualTo(stamp.Set));
            Assert.That(copy.Answer("copy", @"\\server\share\Third\Clinic.rvt").Stamp!.From, Is.EqualTo(copy.Set));
            Assert.That(stamp.Answer("copy", Central).Stamp, Is.Null);
            Assert.That(stamp.Answer("moved", null).Stamp, Is.Null);
            Assert.That(stamp.Answer("later", elsewhere).Stamp, Is.Null);
            Assert.That(stamp.At("Projects/Other").Stamp!.Set, Is.EqualTo(stamp.Set));
        });
    }
}
