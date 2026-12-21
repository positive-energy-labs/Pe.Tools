using Autodesk.Revit.DB.Mechanical;
using Pe.Revit.Global.Lib.Mep;
using Pe.Revit.Tests.Proofs;
using Pe.Revit.Tests.Rehearsal;
using Pe.Shared.RevitData.Ducts;

namespace Pe.Revit.Tests;

/// <summary>
///     `ducts.ports` on one real duct: both end ports with finite frames, and Connector.Flow withheld (absent, never read)
///     under network-based calculations, where its getter can kill Revit. Both reads see committed changes before rollback.
/// </summary>
[TestFixture]
public sealed class DuctPortsTests {
    [Test]
    public void Reads_both_end_ports_and_withholds_connector_flow_under_network_calculations(UIApplication uiApplication) {
        var app = uiApplication.Application;
        var document = DuctWriteGuardProofTests.Project(app);
        try {
            using var group = new TransactionGroup(document, "ducts.ports proof");
            Assert.That(group.Start(), Is.EqualTo(TransactionStatus.Started));

            // Create the duct with legacy calculations already active. Never read flow during an engine change.
            SetNetworkCalculations(false);
            var ductType = Rehearse.First<DuctType>(document, t => t.Shape == ConnectorProfileType.Round).Id;
            var systemType = Rehearse.First<MechanicalSystemType>(document,
                t => t.SystemClassification == MEPSystemClassification.SupplyAir).Id;
            var level = Rehearse.First<Level>(document).Id;
            long ductId;
            using (var create = new Transaction(document, "Create open supply duct")) {
                _ = create.Start();
                ductId = Duct.Create(document, systemType, ductType, level, XYZ.Zero, new XYZ(10, 0, 0)).Id.Value();
                Assert.That(create.Commit(), Is.EqualTo(TransactionStatus.Committed));
            }

            // A native crash can close the runner pipe before NUnit returns any output.
            app.WriteJournalComment("DuctPortsTests: legacy read starting", true);
            var legacy = DuctPorts.Read(document, [ductId]);
            app.WriteJournalComment("DuctPortsTests: legacy read returned", true);
            SetNetworkCalculations(true);
            app.WriteJournalComment("DuctPortsTests: network read starting", true);
            var network = DuctPorts.Read(document, [ductId, ductId]);
            app.WriteJournalComment("DuctPortsTests: network read returned", true);
            Assert.That(group.RollBack(), Is.EqualTo(TransactionStatus.RolledBack));

            Assert.That(network.Elements, Has.Count.EqualTo(1), "duplicate ids are read once");
            Assert.Multiple(() => {
                Assert.That(legacy.NetworkBasedCalculations, Is.False);
                Assert.That(network.NetworkBasedCalculations, Is.True);
                foreach (var read in new[] { legacy, network }) {
                    var element = read.Elements.Single();
                    Assert.That(element.ElementId, Is.EqualTo(ductId));
                    var ports = element.Ports;
                    Assert.That(ports.Select(port => port.Kind), Is.EqualTo(new[] { "end", "end" }));
                    Assert.That(ports.Select(port => port.ConnectorId).Distinct().Count(), Is.EqualTo(2));
                    Assert.That(ports.All(port => port.OriginFt.Concat(port.BasisZ).All(double.IsFinite)), Is.True);
                    Assert.That(ports.All(port => port.PhysicalPeers.Count == 0 && !port.IsConnected), Is.True);
                }
                foreach (var port in legacy.Elements.Single().Ports) {
                    Assert.That(port.RevitFlow.State, Is.EqualTo(DuctReadState.Value), port.RevitFlow.Error);
                    Assert.That(port.RevitFlow.Cfm is double cfm && double.IsFinite(cfm), Is.True);
                }
                foreach (var port in network.Elements.Single().Ports) {
                    Assert.That(port.RevitFlow.State, Is.EqualTo(DuctReadState.Absent));
                    Assert.That(port.RevitFlow.Cfm, Is.Null);
                }
            });
            Assert.Throws<ArgumentException>(() => DuctPorts.Read(document, [level.Value()]));

            void SetNetworkCalculations(bool enabled) {
                app.WriteJournalComment($"DuctPortsTests: setting NetworkBasedCalculations = {enabled}", true);
                using var change = new Transaction(document, $"Network-based calculations = {enabled}");
                _ = change.Start();
                DuctSettings.GetDuctSettings(document).NetworkBasedCalculations = enabled;
                Assert.That(change.Commit(), Is.EqualTo(TransactionStatus.Committed));
                Assert.That(DuctSettings.GetDuctSettings(document).NetworkBasedCalculations, Is.EqualTo(enabled));
                app.WriteJournalComment($"DuctPortsTests: confirmed NetworkBasedCalculations = {enabled}", true);
            }
        } finally {
            RevitFamilyFixtureHarness.CloseDocument(document);
        }
    }
}
