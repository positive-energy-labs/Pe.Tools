using NUnit.Framework;
using Pe.Shared.RevitData.Ducts;

namespace Pe.Shared.Tests.RevitData;

[TestFixture]
public sealed class DuctParameterSlotTests {
    private static readonly DuctParameterSlots Defaults = new(
        "PE_M_Fan_ExternalStaticPressure", null, "PE_M_Fan_AirFlowDesign", "Pressure Drop",
        "PE_M_Grd_ExternalStaticPressure", "Pe_C", "PE_M_Grd_AirFlow", "PE_G___TagInstance");

    [Test]
    public void Names_nobody_set_and_blank_names_read_the_defaults() {
        Assert.That(new DuctParameterSlotOverrides().Resolve(), Is.EqualTo(Defaults));
        Assert.That(new DuctParameterSlotOverrides(FanFlow: " ", ComponentDrop: "", TerminalDrop: " ", FittingCoefficient: "",
            TerminalFlow: " ", Label: " ").Resolve(), Is.EqualTo(Defaults));
    }

    [Test]
    public void A_firm_with_its_own_names_reads_none_of_the_defaults() {
        var own = new DuctParameterSlotOverrides("", null, "Design Flow", "Loss", "Grille Loss", "C", "revit:Flow", " Mark ").Resolve();
        Assert.That(own, Is.EqualTo(new DuctParameterSlots(null, null, "Design Flow", "Loss", "Grille Loss", "C", "revit:Flow", "Mark")));
    }

    [Test]
    public void One_own_name_leaves_the_other_defaults_alone() =>
        Assert.That(new DuctParameterSlotOverrides(Label: "Mark").Resolve(), Is.EqualTo(Defaults with { Label = "Mark" }));
}
