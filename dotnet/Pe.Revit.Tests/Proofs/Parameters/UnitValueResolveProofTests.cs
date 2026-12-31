using Pe.Revit.Parameters;
using System.Globalization;
using Pe.Revit.DocumentData.Parameters;
using Pe.Shared.RevitData;

namespace Pe.Revit.Tests;

[TestFixture]
public sealed class UnitValueResolveProofTests {
    private static readonly string AirFlow = SpecTypeId.AirFlow.TypeId;

    [Test]
    public void Bare_numbers_use_the_column_unit_and_explicit_units_are_converted(
        UIApplication uiApplication
    ) {
        var document = RevitFamilyFixtureHarness.CreateProjectDocument(uiApplication.Application);
        try {
            using (var transaction = new Transaction(document, "Seed document air flow units")) {
                _ = transaction.Start();
                var units = document.GetUnits();
                units.SetFormatOptions(SpecTypeId.AirFlow, new FormatOptions(UnitTypeId.LitersPerSecond));
                units.SetFormatOptions(SpecTypeId.Length, new FormatOptions(UnitTypeId.FeetFractionalInches));
                document.SetUnits(units);
                _ = transaction.Commit();
            }

            var cfm = UnitTypeId.CubicFeetPerMinute.TypeId;
            var expected = UnitUtils.Convert(300, UnitTypeId.LitersPerSecond, UnitTypeId.CubicFeetPerMinute);
            var length = SpecTypeId.Length.TypeId;
            var inches = UnitTypeId.Inches.TypeId;
            var width = UnitValueResolver.Resolve(document, new(length, inches, "24"));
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
                        new UnitValueResolveItem(length, inches, "24"),
                    ]
                )
            );

            Assert.Multiple(() => {
                Assert.That(converted.Ok, Is.True, converted.Refusal);
                Assert.That(converted.Value, Is.EqualTo(expected).Within(0.01));
                Assert.That(converted.Text, Does.Not.Contain("CFM"));
                Assert.That(double.Parse(converted.Text!, CultureInfo.CurrentCulture), Is.EqualTo(converted.Value!.Value).Within(0.5));

                Assert.That(bare.Ok, Is.True, bare.Refusal);
                Assert.That(bare.Value, Is.EqualTo(300).Within(0.01));

                Assert.That(refused.Ok, Is.False);
                Assert.That(refused.Value, Is.Null);
                Assert.That(refused.Refusal, Is.Not.Null.And.Not.Empty);

                Assert.That(batch.Ok, Is.True);
                Assert.That(batch.Results, Has.Count.EqualTo(5));
                Assert.That(batch.Results![0].Ok, Is.True);
                Assert.That(batch.Results[0].Value, Is.EqualTo(expected).Within(0.01));
                Assert.That(batch.Results[1].Ok, Is.False);
                Assert.That(batch.Results[1].Refusal, Is.Not.Null.And.Not.Empty);
                Assert.That(batch.Results[2].Ok, Is.False);
                Assert.That(batch.Results[2].Refusal, Is.Not.Null.And.Not.Empty);
                Assert.That(batch.Results[3].Ok, Is.True);
                Assert.That(batch.Results[3].Value, Is.EqualTo(300).Within(0.01));
                Assert.That(width.Value, Is.EqualTo(24).Within(1e-8), width.Refusal);
                Assert.That(batch.Results[4].Value, Is.EqualTo(24).Within(1e-8));
            });
        } finally {
            RevitFamilyFixtureHarness.CloseDocument(document);
        }
    }
}
