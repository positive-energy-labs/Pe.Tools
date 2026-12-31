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

    [Test]
    public void Thousands_grouped_numbers_resolve_in_dot_decimal_documents_and_malformed_or_comma_decimal_stay_safe(
        UIApplication uiApplication
    ) {
        var document = RevitFamilyFixtureHarness.CreateProjectDocument(uiApplication.Application);
        try {
            var lps = UnitTypeId.LitersPerSecond.TypeId;
            var cfm = UnitTypeId.CubicFeetPerMinute.TypeId;
            using (var transaction = new Transaction(document, "Seed dot-decimal grouped airflow")) {
                _ = transaction.Start();
                var units = document.GetUnits();
                units.DecimalSymbol = DecimalSymbol.Dot;
                units.SetFormatOptions(
                    SpecTypeId.AirFlow,
                    new FormatOptions(UnitTypeId.LitersPerSecond) { UseDigitGrouping = true }
                );
                document.SetUnits(units);
                _ = transaction.Commit();
            }

            var plainGrouped = UnitValueResolver.Resolve(document, new(AirFlow, lps, "1,200"));
            var decimalGrouped = UnitValueResolver.Resolve(document, new(AirFlow, lps, "12,345.5"));
            var withUnit = UnitValueResolver.Resolve(document, new(AirFlow, lps, "1,200 L/s"));
            var converted = UnitValueResolver.Resolve(document, new(AirFlow, cfm, "1,200 L/s"));
            var badTwo = UnitValueResolver.Resolve(document, new(AirFlow, lps, "1,20"));
            var badMulti = UnitValueResolver.Resolve(document, new(AirFlow, lps, "1,2,3"));
            var badLeading = UnitValueResolver.Resolve(document, new(AirFlow, lps, "1234,567"));
            var expectedCfm = UnitUtils.Convert(1200, UnitTypeId.LitersPerSecond, UnitTypeId.CubicFeetPerMinute);

            Assert.Multiple(() => {
                Assert.That(plainGrouped.Ok, Is.True, plainGrouped.Refusal);
                Assert.That(plainGrouped.Value, Is.EqualTo(1200).Within(0.01));
                Assert.That(decimalGrouped.Ok, Is.True, decimalGrouped.Refusal);
                Assert.That(decimalGrouped.Value, Is.EqualTo(12345.5).Within(0.01));
                Assert.That(withUnit.Ok, Is.True, withUnit.Refusal);
                Assert.That(withUnit.Value, Is.EqualTo(1200).Within(0.01));
                Assert.That(converted.Ok, Is.True, converted.Refusal);
                Assert.That(converted.Value, Is.EqualTo(expectedCfm).Within(0.05));
                Assert.That(badTwo.Ok, Is.False);
                Assert.That(badTwo.Refusal, Is.Not.Null.And.Not.Empty);
                Assert.That(badMulti.Ok, Is.False);
                Assert.That(badMulti.Refusal, Is.Not.Null.And.Not.Empty);
                Assert.That(badLeading.Ok, Is.False);
                Assert.That(badLeading.Refusal, Is.Not.Null.And.Not.Empty);
            });

            using (var transaction = new Transaction(document, "Switch to comma decimal")) {
                _ = transaction.Start();
                var units = document.GetUnits();
                units.DecimalSymbol = DecimalSymbol.Comma;
                document.SetUnits(units);
                _ = transaction.Commit();
            }

            var commaDecimalMixed = UnitValueResolver.Resolve(document, new(AirFlow, lps, "12,345.5"));
            var commaDecimal = UnitValueResolver.Resolve(document, new(AirFlow, lps, "1,200"));
            Assert.Multiple(() => {
                Assert.That(commaDecimalMixed.Ok, Is.False);
                Assert.That(commaDecimalMixed.Refusal, Is.Not.Null.And.Not.Empty);
                if (commaDecimal.Ok)
                    Assert.That(commaDecimal.Value, Is.EqualTo(1.2).Within(0.01));
            });
        } finally {
            RevitFamilyFixtureHarness.CloseDocument(document);
        }
    }
}
