using NUnit.Framework;
using Pe.Shared.HostContracts.Operations;

namespace Pe.Shared.Portable.Tests.Rehearsal;

/// <summary>
///     The call gate's whole-model geometry rule: a plain Document-subject Read touching Geometry is refused (it would
///     dump whole-model geometry); a TransactRead is admitted, since it rolls back and proving restoration needs a
///     whole-model baseline (rehearsal.native-run).
/// </summary>
[TestFixture]
public sealed class OpCallGateGeometryTests {
    private static HostOperationDefinition Definition(OpEffect effect) =>
        new("test.geometry", typeof(object), typeof(object), OpSubject.Document, OpTouches.Geometry, effect,
            Needs: OpNeeds.ProjectDocument);

    [Test]
    public void A_document_geometry_read_is_refused() {
        var refused = Assert.Throws<BridgeOperationException>(() => OpCallGate.Require(Definition(OpEffect.Read), null));
        Assert.That(refused!.Message, Does.Contain("requires a narrower geometry subject"));
    }

    [Test]
    public void A_document_geometry_transact_read_is_admitted() =>
        Assert.DoesNotThrow(() => OpCallGate.Require(Definition(OpEffect.TransactRead), null));
}
