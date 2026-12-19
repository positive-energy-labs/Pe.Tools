using Pe.Revit.Loader.Documents;
using Pe.Shared.RevitData.Ducts;
using Pe.Revit.Parameters;

namespace Pe.Revit.Global.Lib.Mep;

/// <summary>
///     The Revit half of the duct write guard (raze MAP R4). Every duct write door (`ducts.apply` and its plan,
///     `ducts.heal` and its preview, `ducts.assign-fan` and its preview) calls <see cref="Refusal" /> before it plans or
///     opens a transaction: a finding refuses the entire write. The door derives what must be covered from its own
///     request, so a caller that omits a target is refused rather than trusted. It adds to the existing checks (the
///     dispatcher's exact opening and revision, the store's revision and bytes, the shared-type scope); it relaxes none.
///     ADR 0038/0052 holds: no duct write saves or synchronizes, and Revit refuses both while the write's transaction is
///     open, so neither held act can happen inside one; nothing more is checked here.
/// </summary>
internal static class DuctWriteGuards {
    /// <param name="doc">The document the write is about to change.</param>
    /// <param name="expect">The request's expectation (null refuses).</param>
    /// <param name="written">Every element the request writes.</param>
    /// <param name="inputs">
    ///     Whether the elements touching each written element are decision inputs: a loss price reads its legs. A
    ///     heal or a fan assignment decides from the written elements' own connectors.
    /// </param>
    internal static string? Refusal(Document doc, DuctWriteExpect? expect, IEnumerable<long> written, bool inputs) =>
        DuctWriteGuard.Refusal(Findings(doc, expect, written, inputs));

    internal static IReadOnlyList<DuctGuardFinding> Findings(Document doc, DuctWriteExpect? expect, IEnumerable<long> written, bool inputs) {
        var schemas = DuctSnapshots.LossSchemas();
        return DuctWriteGuard.Judge(expect, Identity(doc), Store(doc), Required(doc, written, inputs),
            id => doc.GetElement(id.ToElementId()) is { } element ? (element.UniqueId, DuctSnapshots.TargetState(element, schemas)) : null);
    }

    /// <summary>
    ///     What a caller observes right now over exactly what the door will require, for callers that decide and write in
    ///     one Revit turn (a test or a script). It proves nothing about a proposal decided earlier: send the snapshot's
    ///     states for that.
    /// </summary>
    internal static DuctWriteExpect Observe(Document doc, IEnumerable<long> written, bool inputs) {
        var schemas = DuctSnapshots.LossSchemas();
        return new DuctWriteExpect(Identity(doc), Store(doc),
            Required(doc, written, inputs).OrderBy(id => id).Select(id => doc.GetElement(id.ToElementId())).OfType<Element>()
                .Select(e => new DuctTargetExpect(e.Id.Value(), e.UniqueId, DuctSnapshots.TargetState(e, schemas))).ToList());
    }

    /// <summary>The request, expecting what the model holds now over the targets its door derives (see <see cref="Observe" />).</summary>
    internal static DuctApplyRequest Observed(Document doc, DuctApplyRequest request) =>
        request with { Expect = Observe(doc, DuctApplier.Targets(request).SelectMany(t => t.Ids), inputs: true) };

    /// <inheritdoc cref="Observed(Document, DuctApplyRequest)" />
    internal static DuctHealRequest Observed(Document doc, DuctHealRequest request) =>
        request with { Expect = Observe(doc, DuctHealer.TargetElementIds(request), inputs: false) };

    /// <inheritdoc cref="Observed(Document, DuctApplyRequest)" />
    internal static DuctAssignFanRequest Observed(Document doc, DuctAssignFanRequest request) =>
        request with { Expect = Observe(doc, [request.SystemId, request.UnitId], inputs: false) };

    /// <summary>The written ids, plus every element touching one when those are decision inputs.</summary>
    private static HashSet<long> Required(Document doc, IEnumerable<long> written, bool inputs) {
        var writes = written.Distinct().ToList();
        var required = new HashSet<long>(writes);
        if (inputs)
            foreach (var id in writes)
                if (doc.GetElement(id.ToElementId()) is { } element)
                    required.UnionWith(DuctSnapshots.Neighbours(element));
        return required;
    }

    private static string Store(Document doc) => DuctWriteState.Store(OwnerBlobStore.Read(doc, DuctLossStore.Owner).Raw);

    private static DuctDocumentExpect Identity(Document doc) =>
        PeDocumentIdentity.TryGetKey(doc, out var key)
            ? new DuctDocumentExpect(key.Value, PeDocumentIdentity.SourceOf(doc).Value)
            : new DuctDocumentExpect("unavailable", "unavailable");
}
