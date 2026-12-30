using Pe.Revit.FamilyFoundry.Operations;
using Pe.Shared.RevitData.Families;

namespace Pe.Revit.Tests;

[TestFixture]
public sealed class DataTypeMeasureCensusTests {
    [Test]
    public void Length_measure_is_exactly_the_specs_Revit_measures_in_feet() {
        foreach (DataType dt in Enum.GetValues(typeof(DataType))) {
            var spec = SetParamMetadata.Spec(dt);
            var inFeet = UnitUtils.IsMeasurableSpec(spec) && UnitUtils.GetValidUnits(spec).Contains(UnitTypeId.Feet);
            Assert.That(dt.Measure() == DataType.Length, Is.EqualTo(inFeet), $"{dt} ({spec.TypeId})");
        }
    }
}
