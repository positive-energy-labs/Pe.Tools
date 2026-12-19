using Pe.Revit.Loader.Documents;
using Pe.Shared.RevitData;
using Pe.Shared.RevitData.Ducts;
using Pe.Revit.Parameters;

namespace Pe.Revit.Global.Lib.Mep;

/// <summary>
///     The Revit half of the duct write guard (raze MAP R4). Every duct write door (`ducts.apply` and its plan,
///     `ducts.heal` and its preview, `ducts.assign-fan` and its preview) calls <see cref="Refusal" /> with the coverage
///     it derives itself (`DuctApplier.Coverage`, `DuctHealer.Coverage`, `DuctFanAssigner.Coverage`) before it plans or
///     opens a transaction: a finding refuses the entire write, so a caller that omits an input is refused rather than
///     trusted. It adds to the existing checks (the dispatcher's exact opening, revision and source, the store's revision
///     and bytes, the shared-type scope); it relaxes none. ADR 0038/0052 holds: no duct write saves or synchronizes, and
///     Revit refuses both while the write's transaction is open, so neither held act can happen inside one; nothing more
///     is checked here.
/// </summary>
internal static class DuctWriteGuards {
    /// <param name="doc">The document the write is about to change.</param>
    /// <param name="expect">The request's expectation (null refuses).</param>
    /// <param name="coverage">What the door derived it writes and reads.</param>
    internal static string? Refusal(Document doc, DuctWriteExpect? expect, DuctWriteCoverage coverage) {
        var schemas = DuctSnapshots.LossSchemas();
        return DuctWriteGuard.Refusal(DuctWriteGuard.Judge(expect, Opening(doc), Store(doc), coverage,
            id => doc.GetElement(id.ToElementId()) is { } element ? (element.UniqueId, DuctSnapshots.TargetState(element, schemas)) : null));
    }

    /// <summary>
    ///     What a caller observes right now over exactly what the door will require, for callers that decide and write in
    ///     one Revit turn (a test). It proves nothing about a proposal decided earlier: send the proposal's reads for that.
    ///     An incomplete coverage still refuses at the door.
    /// </summary>
    internal static DuctWriteExpect Observe(Document doc, DuctWriteCoverage coverage) {
        var schemas = DuctSnapshots.LossSchemas();
        return new DuctWriteExpect(
            Opening(doc) ?? throw new InvalidOperationException("The document has no SDK identity; no duct write can be expected of it."),
            Store(doc),
            coverage.Required.Distinct().OrderBy(id => id).Select(id => doc.GetElement(id.ToElementId())).OfType<Element>()
                .Select(e => new DuctTargetExpect(e.Id.Value(), e.UniqueId, DuctSnapshots.TargetState(e, schemas))).ToList());
    }

    /// <summary>The request, expecting what the model holds now over the coverage its door derives (see <see cref="Observe" />).</summary>
    internal static DuctApplyRequest Observed(Document doc, DuctApplyRequest request) =>
        request with { Expect = Observe(doc, DuctApplier.Coverage(doc, request)) };

    /// <inheritdoc cref="Observed(Document, DuctApplyRequest)" />
    internal static DuctHealRequest Observed(Document doc, DuctHealRequest request) =>
        request with { Expect = Observe(doc, DuctHealer.Coverage(doc, request)) };

    /// <inheritdoc cref="Observed(Document, DuctApplyRequest)" />
    internal static DuctAssignFanRequest Observed(Document doc, DuctAssignFanRequest request) =>
        request with { Expect = Observe(doc, DuctFanAssigner.Coverage(doc, request)) };

    private static string Store(Document doc) => DuctWriteState.Store(OwnerBlobStore.Read(doc, DuctLossStore.Owner).Raw);

    /// <summary>The live opening (key, source, fence), or null when the SDK cannot identify the document: the judge refuses that.</summary>
    private static DuctDocumentExpect? Opening(Document doc) {
        try {
            var basis = PeDocumentIdentity.Observe(doc);
            var fence = basis.Fence;
            return new DuctDocumentExpect(basis.Key.Value, basis.Source.Value, new DocumentOpenFence(fence.IncarnationId, fence.OpenId, fence.KeyEpoch));
        } catch (Exception) {
            // Fail closed: whatever the SDK throws for an unidentified document, the judge refuses a null opening.
            return null;
        }
    }
}
