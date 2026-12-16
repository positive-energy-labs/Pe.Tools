using Newtonsoft.Json;
using Newtonsoft.Json.Linq;
using Pe.Shared.RevitData;
using Pe.Shared.RevitData.Families;

namespace Pe.Shared.Portable.Tests.RevitData;

/// <summary>
///     Contract-level proof for <c>mk-w2-4</c>: authored family snapshots (<see cref="AuthoredFamilySnapshot" />)
///     and matrix reading outputs (<see cref="FamilySnapshotRecord" />) are distinct, mutually non-assignable
///     types with disjoint wire property shapes so neither C# nor structurally typed TypeScript can cross-feed
///     Matrix outputs back into <see cref="LoadedFamiliesMatrixRequest.Snapshots" />.
/// </summary>
[TestFixture]
public sealed class FamiliesRecordSplitTests {
    private static FamilyParameterSnapshot SampleParameter(string name, string value) => new(
        new ParameterDefinitionDescriptor(
            new ParameterIdentity($"fp:{name}", ParameterIdentityKind.NameFallback, name, null, null, null),
            IsInstance: false,
            DataTypeId: "autodesk.spec.aec:length-2.0.0",
            DataTypeLabel: "Length",
            GroupTypeId: "autodesk.parameter.group:geometry-1.0.0",
            GroupTypeLabel: "Dimensions"),
        LoadedFamilyParameterKind.FamilyParameter,
        LoadedFamilyParameterPresence.Family,
        "Double",
        FormulaState.None,
        Formula: null,
        new Dictionary<string, string?> { ["Standard"] = value }
    );

    [Test]
    public void Request_snapshots_and_matrix_families_are_distinct_non_assignable_types() {
        var requestSnapshotsProp = typeof(LoadedFamiliesMatrixRequest).GetProperty(nameof(LoadedFamiliesMatrixRequest.Snapshots))!;
        var dataFamiliesProp = typeof(LoadedFamiliesMatrixData).GetProperty(nameof(LoadedFamiliesMatrixData.Families))!;
        var dataAuthoredProp = typeof(LoadedFamiliesMatrixData).GetProperty(nameof(LoadedFamiliesMatrixData.AuthoredSnapshots))!;

        var snapshotInputType = requestSnapshotsProp.PropertyType.GetGenericArguments().Single();
        var matrixOutputType = dataFamiliesProp.PropertyType.GetGenericArguments().Single();
        var authoredOutputType = dataAuthoredProp.PropertyType.GetGenericArguments().Single();

        Assert.Multiple(() => {
            Assert.That(snapshotInputType, Is.EqualTo(typeof(AuthoredFamilySnapshot)));
            Assert.That(authoredOutputType, Is.EqualTo(typeof(AuthoredFamilySnapshot)));
            Assert.That(matrixOutputType, Is.EqualTo(typeof(FamilySnapshotRecord)));
            Assert.That(snapshotInputType, Is.Not.EqualTo(matrixOutputType));
            Assert.That(snapshotInputType.IsAssignableFrom(matrixOutputType), Is.False,
                "Matrix output record must not be assignable to authored snapshot input.");
            Assert.That(matrixOutputType.IsAssignableFrom(snapshotInputType), Is.False,
                "Authored snapshot input must not be assignable to matrix output record.");
        });
    }

    [Test]
    public void Authored_and_matrix_records_have_disjoint_wire_shapes_for_structural_type_safety() {
        var authoredProps = typeof(AuthoredFamilySnapshot).GetProperties().Select(p => p.Name).ToHashSet(StringComparer.Ordinal);
        var matrixProps = typeof(FamilySnapshotRecord).GetProperties().Select(p => p.Name).ToHashSet(StringComparer.Ordinal);

        Assert.Multiple(() => {
            // Authored snapshots carry AuthoredParameters and zero project-side decoration.
            Assert.That(authoredProps, Does.Contain(nameof(AuthoredFamilySnapshot.AuthoredParameters)));
            Assert.That(authoredProps, Does.Not.Contain(nameof(FamilySnapshotRecord.Parameters)));
            Assert.That(authoredProps, Does.Not.Contain(nameof(FamilySnapshotRecord.PlacedInstanceCount)));
            Assert.That(authoredProps, Does.Not.Contain(nameof(FamilySnapshotRecord.ScheduleNames)));

            // Matrix output records carry project-enriched Parameters, PlacedInstanceCount, ScheduleNames, never AuthoredParameters.
            Assert.That(matrixProps, Does.Contain(nameof(FamilySnapshotRecord.Parameters)));
            Assert.That(matrixProps, Does.Contain(nameof(FamilySnapshotRecord.PlacedInstanceCount)));
            Assert.That(matrixProps, Does.Contain(nameof(FamilySnapshotRecord.ScheduleNames)));
            Assert.That(matrixProps, Does.Not.Contain(nameof(AuthoredFamilySnapshot.AuthoredParameters)));

            // Neither record's property set is a subset of the other (prevents structural cross-assignment in TS).
            Assert.That(authoredProps.IsSubsetOf(matrixProps), Is.False);
            Assert.That(matrixProps.IsSubsetOf(authoredProps), Is.False);
        });
    }

    [Test]
    public void Wire_json_roundtrips_authored_and_matrix_phases_without_cross_pollination() {
        var authored = new AuthoredFamilySnapshot(
            FamilyId: 42,
            FamilyUniqueId: "uid-42",
            FamilyName: "VAV Box",
            CategoryName: "Mechanical Equipment",
            VersionGuid: "11111111-1111-1111-1111-111111111111",
            TypeNames: ["Standard"],
            AuthoredParameters: [SampleParameter("Width", "24 in")],
            Issues: [],
            IsPartial: false
        );
        var matrixRecord = new FamilySnapshotRecord(
            FamilyId: 42,
            FamilyUniqueId: "uid-42",
            FamilyName: "VAV Box",
            CategoryName: "Mechanical Equipment",
            VersionGuid: null,
            TypeNames: ["Standard"],
            Parameters: [SampleParameter("Width", "2'-0\"")],
            Issues: [new RevitDataIssue("ProjectValuesCollected", RevitDataIssueSeverity.Info, "VAV Box")],
            IsPartial: false,
            PlacedInstanceCount: 5,
            ScheduleNames: ["Mechanical Equipment Schedule"]
        );

        var extractResponse = new LoadedFamiliesMatrixData([], [], ElapsedMs: 12.5, AuthoredSnapshots: [authored]);
        var matrixResponse = new LoadedFamiliesMatrixData([matrixRecord], [], Page: new RevitDataResultPage(1, 1, false));
        var matrixRequest = new LoadedFamiliesMatrixRequest(Filter: null, Snapshots: [authored]);

        var extractJson = JsonConvert.SerializeObject(extractResponse);
        var matrixJson = JsonConvert.SerializeObject(matrixResponse);
        var requestJson = JsonConvert.SerializeObject(matrixRequest);

        var roundtrippedExtract = JsonConvert.DeserializeObject<LoadedFamiliesMatrixData>(extractJson)!;
        var roundtrippedMatrix = JsonConvert.DeserializeObject<LoadedFamiliesMatrixData>(matrixJson)!;
        var roundtrippedRequest = JsonConvert.DeserializeObject<LoadedFamiliesMatrixRequest>(requestJson)!;

        Assert.Multiple(() => {
            Assert.That(roundtrippedExtract.Families, Is.Empty);
            Assert.That(roundtrippedExtract.AuthoredSnapshots, Has.Count.EqualTo(1));
            Assert.That(roundtrippedExtract.AuthoredSnapshots![0].FamilyId, Is.EqualTo(42));
            Assert.That(roundtrippedExtract.AuthoredSnapshots[0].AuthoredParameters.Single().ValuesPerType["Standard"], Is.EqualTo("24 in"));

            Assert.That(roundtrippedMatrix.AuthoredSnapshots, Is.Null);
            Assert.That(roundtrippedMatrix.Families, Has.Count.EqualTo(1));
            Assert.That(roundtrippedMatrix.Families[0].PlacedInstanceCount, Is.EqualTo(5));
            Assert.That(roundtrippedMatrix.Families[0].ScheduleNames, Is.EqualTo(new[] { "Mechanical Equipment Schedule" }));
            Assert.That(roundtrippedMatrix.Families[0].Parameters.Single().ValuesPerType["Standard"], Is.EqualTo("2'-0\""));

            Assert.That(roundtrippedRequest.Snapshots, Has.Count.EqualTo(1));
            Assert.That(roundtrippedRequest.Snapshots![0].AuthoredParameters.Single().Definition.Identity.Name, Is.EqualTo("Width"));

            // Raw JSON wire check: authored snapshot emits no project fields; matrix record emits no AuthoredParameters.
            var authoredObj = JObject.Parse(JsonConvert.SerializeObject(authored));
            Assert.That(authoredObj["AuthoredParameters"], Is.Not.Null);
            Assert.That(authoredObj["Parameters"], Is.Null);
            Assert.That(authoredObj["PlacedInstanceCount"], Is.Null);
            Assert.That(authoredObj["ScheduleNames"], Is.Null);

            var matrixObj = JObject.Parse(JsonConvert.SerializeObject(matrixRecord));
            Assert.That(matrixObj["Parameters"], Is.Not.Null);
            Assert.That(matrixObj["PlacedInstanceCount"]?.Value<int>(), Is.EqualTo(5));
            Assert.That(matrixObj["AuthoredParameters"], Is.Null);
        });
    }
}
