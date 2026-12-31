using Pe.Revit.Parameters;
using System.Globalization;
using Pe.Revit.DocumentData.Parameters;
using Pe.Shared.RevitData;

namespace Pe.Revit.Tests;

[TestFixture]
public sealed class UnitValueResolveProofTests {
    private static readonly string AirFlow = SpecTypeId.AirFlow.TypeId;

    [Test]
    public void Typed_text_is_read_by_the_document_and_answered_in_the_unit_the_surface_renders(
        UIApplication uiApplication
    ) {
        var document = RevitFamilyFixtureHarness.CreateProjectDocument(uiApplication.Application);
        try {
            using (var transaction = new Transaction(document, "Seed document air flow units")) {
                _ = transaction.Start();
                var units = document.GetUnits();
                units.SetFormatOptions(SpecTypeId.AirFlow, new FormatOptions(UnitTypeId.LitersPerSecond));
                document.SetUnits(units);
                _ = transaction.Commit();
            }

            var cfm = UnitTypeId.CubicFeetPerMinute.TypeId;
            var converted = UnitValueResolver.Resolve(document, new UnitValueResolveRequest(AirFlow, cfm, "300 L/s"));
            var bare = UnitValueResolver.Resolve(document, new UnitValueResolveRequest(AirFlow, cfm, "300"));
            var refused = UnitValueResolver.Resolve(document, new UnitValueResolveRequest(AirFlow, cfm, "not a number"));
            var batch = UnitValueResolver.Resolve(
                document,
                new UnitValueResolveRequest(
                    AirFlow,
                    cfm,
                    "300 L/s",
                    [
                        new UnitValueResolveItem(AirFlow, cfm, "300 L/s"),
                        new UnitValueResolveItem(AirFlow, cfm, "not a number"),
                        new UnitValueResolveItem("bad-spec", cfm, "300"),
                        new UnitValueResolveItem(AirFlow, cfm, "300"),
                    ]
                )
            );

            Assert.Multiple(() => {
                Assert.That(converted.Ok, Is.True, converted.Refusal);
                Assert.That(converted.Value, Is.EqualTo(635.664).Within(0.01));
                Assert.That(converted.Text, Does.Not.Contain("CFM"));
                Assert.That(double.Parse(converted.Text!, CultureInfo.CurrentCulture), Is.EqualTo(converted.Value!.Value).Within(0.5));

                Assert.That(bare.Ok, Is.True, bare.Refusal);
                Assert.That(bare.Value, Is.EqualTo(635.664).Within(0.01));

                Assert.That(refused.Ok, Is.False);
                Assert.That(refused.Value, Is.Null);
                Assert.That(refused.Refusal, Is.Not.Null.And.Not.Empty);

                Assert.That(batch.Ok, Is.True);
                Assert.That(batch.Results, Has.Count.EqualTo(4));
                Assert.That(batch.Results![0].Ok, Is.True);
                Assert.That(batch.Results[0].Value, Is.EqualTo(635.664).Within(0.01));
                Assert.That(batch.Results[1].Ok, Is.False);
                Assert.That(batch.Results[1].Refusal, Is.Not.Null.And.Not.Empty);
                Assert.That(batch.Results[2].Ok, Is.False);
                Assert.That(batch.Results[2].Refusal, Is.Not.Null.And.Not.Empty);
                Assert.That(batch.Results[3].Ok, Is.True);
                Assert.That(batch.Results[3].Value, Is.EqualTo(635.664).Within(0.01));
            });
        } finally {
            RevitFamilyFixtureHarness.CloseDocument(document);
        }
    }
}
