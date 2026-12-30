using Autodesk.Revit.DB.Electrical;
using Autodesk.Revit.DB.Mechanical;
using Autodesk.Revit.DB.Plumbing;
using Pe.Shared.RevitData.Families;

namespace Pe.Revit.Tests;

[TestFixture]
public sealed class ConnectorRevitNamesCensusTests {
    [Test]
    public void Every_contract_value_names_a_revit_member_and_back() {
        foreach (ConnectorSystemType t in Enum.GetValues(typeof(ConnectorSystemType))) {
            var name = ConnectorRevitNames.RevitName(t);
            Assert.That(Enum.IsDefined(typeof(DuctSystemType), name) || Enum.IsDefined(typeof(PipeSystemType), name) ||
                        Enum.IsDefined(typeof(ElectricalSystemType), name), Is.True, $"{t} → {name}");
            Assert.That(Enum.IsDefined(typeof(MEPSystemClassification), name) || name == nameof(ConnectorSystemType.Data), Is.True, $"{t} → {name}");
        }
        foreach (var name in Enum.GetNames(typeof(PipeSystemType)).Concat(Enum.GetNames(typeof(DuctSystemType))).Concat(Enum.GetNames(typeof(ElectricalSystemType)))
                     .Where(n => n != "UndefinedSystemType"))
            Assert.That(ConnectorRevitNames.FromRevitName<ConnectorSystemType>(name), Is.Not.Null, name);
        foreach (FlowDirection v in Enum.GetValues(typeof(FlowDirection))) Assert.That(Enum.IsDefined(typeof(FlowDirectionType), ConnectorRevitNames.RevitName(v)), v.ToString());
        foreach (FlowConfiguration v in Enum.GetValues(typeof(FlowConfiguration))) Assert.That(Enum.IsDefined(typeof(PipeFlowConfigurationType), ConnectorRevitNames.RevitName(v)), v.ToString());
        foreach (LossMethod v in Enum.GetValues(typeof(LossMethod))) Assert.That(Enum.IsDefined(typeof(PipeLossMethodType), ConnectorRevitNames.RevitName(v)), v.ToString());
    }
}
