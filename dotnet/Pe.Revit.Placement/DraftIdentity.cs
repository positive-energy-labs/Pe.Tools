using Autodesk.Revit.DB.ExtensibleStorage;
using Newtonsoft.Json;
using Pe.Revit.Loader.Documents;
using Pe.Shared.RevitData.Placement;

namespace Pe.Revit.Placement;

/// <summary>A Placement call refused and rolled its own unit back: the model holds the exact prior draft.</summary>
public sealed class PlacementRefusedException(
    string message,
    Exception? inner = null,
    PlacementFailureKind failureKind = PlacementFailureKind.None,
    string? blocker = null)
    : InvalidOperationException(message, inner) {
    public PlacementFailureKind FailureKind { get; } = failureKind;
    public string? Blocker { get; } = blocker;
}

/// <summary>
///     The draft is the members its solve record names. The record (an ExtensibleStorage entity on one member, in the
///     same undo unit that made them) lists the exact sorted UniqueIds the current generation owns: placeholders
///     before conversion, then the converted ducts and every fitting. Only those members are ever replaced, deleted,
///     retagged or left out as self; the Comments tag is a display and filter label and never proves ownership, so a
///     foreign element or a copied real duct carrying it is an ordinary obstacle that no call touches. A copied
///     member carries a copy of the entity, but its own UniqueId is not on that list, so it never reads as a record.
///     Every member also carries its own member stamp (document key, generation, its own UniqueId). Revit copies the
///     stamp with the element, so a placeholder whose stamp names a recorded member of the current generation in
///     this document, under a UniqueId of its own, is a genuine copy of the draft: the only unrecorded element a
///     new draft replaces. A placeholder with no stamp is never Placement's, whatever its Comments say; one whose
///     stamp no current record accounts for (another document, generation or no record) refuses every replacing
///     call instead of being guessed at.
///     Identity is (document key, solve generation, level, system, owned UniqueIds with each member's mark and comments,
///     live duct size, duct type and duct system type, target connectors, connection intent). A drag changes geometry,
///     not identity; a duct resize, type or System Type change does, because Clearance sizes every run from the solve and
///     the system refusal reads the solve's system, and a Comments or Mark edit is the designer's, which no replacing call
///     may delete. Fitting system type is excluded because Revit populates it read-only after commit.
///     Save As re-keys the document and a copied placeholder is a draft piece outside the record, so both break it.
///     Derived report text is not bound, so a draft restored by Revit Undo still validates.
/// </summary>
internal static class DraftIdentity {
    // A new schema: the owned list joined the record (no shipped model holds the earlier one).
    private static readonly Guid SchemaId = new("3c0f3f4e-2b1d-4a7e-9d65-0e5c2a7b8f41");
    private const string SolveField = "Solve", DigestField = "Digest", OwnedField = "Owned";
    // Per-member stamp (new with the record's member binding; no shipped model holds a Placement draft).
    private static readonly Guid MemberSchemaId = new("e139aea8-fa1b-46ad-8b5a-5e16666fb944");
    private const string DocumentField = "Document", GenerationField = "Generation", OriginalField = "OriginalUniqueId";

    /// <summary>The active record: its holder, solve, digest, owned UniqueIds and the owned members still in the model.</summary>
    private sealed record Active(Element Holder, SolveDto? Solve, string? Digest, IReadOnlyList<string> Owned, Element[] Members);

    /// <summary>Binds <paramref name="solve" /> to exactly <paramref name="owned" />, the members this call made
    /// (placeholders, or the converted ducts and fittings). Call inside the unit that created them.</summary>
    internal static void Record(Document doc, SolveDto solve, IEnumerable<Element> owned) {
        if (solve.Generation == Guid.Empty) solve.Generation = Guid.NewGuid();
        var members = owned.OrderBy(e => e.UniqueId, StringComparer.Ordinal).ToArray();
        if (members.Length == 0) throw new PlacementRefusedException("No draft member can hold the solve record.");
        if (Find(doc) != null) throw new PlacementRefusedException("A previous draft record survives; refusing to bind a second one.");
        // Schema registration is session-wide and outlives a rolled-back unit; only the entity is undone.
        var schema = Schema.Lookup(SchemaId) ?? CreateSchema();
        using var entity = new Entity(schema);
        entity.Set(SolveField, JsonConvert.SerializeObject(solve, TK.Json));
        entity.Set(DigestField, Digest(doc, solve, members));
        entity.Set<IList<string>>(OwnedField, members.Select(m => m.UniqueId).ToList());
        members[0].SetEntity(entity);
        var stamp = Schema.Lookup(MemberSchemaId) ?? CreateMemberSchema();
        var key = PeDocumentIdentity.KeyOf(doc).Value;
        foreach (var member in members) {
            using var own = new Entity(stamp);
            own.Set(DocumentField, key);
            own.Set(GenerationField, solve.Generation.ToString("D"));
            own.Set(OriginalField, member.UniqueId);
            member.SetEntity(own);
        }
    }

    /// <summary>The solve record of the current draft or converted increment, or null. Comparison only.</summary>
    internal static SolveDto? Read(Document doc) => Find(doc)?.Solve;

    /// <summary>True when an active Placement record currently holds unconverted placeholder ducts.</summary>
    internal static bool HasPlaceholderDraft(Document doc) {
        try {
            var draft = Find(doc);
            return draft != null && draft.Members.Length > 0 && draft.Members.All(m => m is Duct { IsPlaceholder: true });
        } catch (PlacementRefusedException) {
            return false;
        }
    }

    /// <summary>The current record's members still in the model (empty without a record): the route's own.</summary>
    internal static IReadOnlyList<Element> Members(Document doc) => Find(doc)?.Members ?? [];

    /// <summary>The live draft's solve record and its placeholders, refused unless its identity still holds.</summary>
    internal static (SolveDto Solve, Duct[] Placeholders) Require(Document doc, Level level) {
        var draft = Find(doc) ?? throw new PlacementRefusedException("No draft in the model. Call Solve() or a verbs Commit() first.", failureKind: PlacementFailureKind.StaleDraft);
        if (draft.Members.Any(m => m is not Duct { IsPlaceholder: true }))
            throw new PlacementRefusedException("Draft already converted. Call Keep() to retain it or Solve() to replace it.", failureKind: PlacementFailureKind.StaleDraft);
        var placeholders = draft.Members.Cast<Duct>().ToArray();
        if (draft.Solve?.Incomplete is { } incomplete)
            throw new PlacementRefusedException(
                "Incomplete draft. " + incomplete,
                failureKind: draft.Solve.IncompleteFailureKind != PlacementFailureKind.None
                    ? draft.Solve.IncompleteFailureKind
                    : PlacementFailureKind.UnresolvedCheck,
                blocker: draft.Solve.IncompleteBlocker);
        if (draft.Solve == null || draft.Solve.LevelId != level.Id.Value() || placeholders.Length != draft.Owned.Count
            || Copies(doc, draft).Count > 0 || draft.Digest != Digest(doc, draft.Solve, placeholders))
            throw new PlacementRefusedException(
                "stale draft: document, level, solve, terminal or draft members changed. Re-run Solve() before Commit().",
                failureKind: PlacementFailureKind.StaleDraft);
        return (draft.Solve, placeholders);
    }

    /// <summary>
    ///     Clears the recorded draft for a new one (Solve, automatic conversion with an intent, a verbs draft) only when
    ///     <see cref="PlacementDraftRules.MayReplace" /> proves it is the draft Placement made: a placeholder draft, or a
    ///     converted increment exactly as conversion left it. Otherwise it refuses and deletes nothing, so a designer's
    ///     edits to a converted, unkept increment are never replaced (Settled Decision #1 keeps an unchanged one replaceable).
    /// </summary>
    internal static (IReadOnlyList<ElementId> Owned, IReadOnlyList<ElementId> Copies) Replace(Document doc) {
        if (PlacementDraftRules.MayReplace(Snapshot(doc)) is PlacementReplaceDecision.Refused refused)
            throw new PlacementRefusedException(refused.Reason, failureKind: refused.Kind,
                blocker: refused.Edited.Count > 0 ? string.Join(", ", refused.Edited) : null);
        return Clear(doc);
    }

    /// <summary>The placeholder content digest (<see cref="Identity" />) a converted increment was converted from, or null
    /// for a placeholder draft, no record, or an increment that recorded none. Keep's content pin binds it.</summary>
    internal static string? ConvertedFrom(Document doc) => Find(doc)?.Solve?.Converted?.From;

    /// <summary>The current draft's identity (generation and content digest) as it stands, or null without one.</summary>
    internal static PlacementDraftIdentity? Identity(Document doc) {
        var draft = Find(doc);
        if (draft?.Solve is not { } solve) return null;
        var geometry = draft.Members.ToDictionary(m => m.UniqueId, m => (IReadOnlyList<double>)KeepProof.Geometry(m), StringComparer.Ordinal);
        return new PlacementDraftIdentity(solve.Generation.ToString("D"), PlacementDraftDigest.Content(Binding(doc, solve, draft.Members), geometry));
    }

    /// <summary>One member's identity fingerprint: what the record's digest binds for it.</summary>
    internal static PlacementDraftMemberFingerprint Fingerprint(Document doc, Element e) => new(
        UniqueId: e.UniqueId,
        CategoryId: e.Category?.Id.Value(),
        Mark: e.get_Parameter(BuiltInParameter.ALL_MODEL_MARK)?.AsString(),
        IsDuct: e is Duct,
        IsPlaceholder: (e as Duct)?.IsPlaceholder,
        Width: Length(e, BuiltInParameter.RBS_CURVE_WIDTH_PARAM),
        Height: Length(e, BuiltInParameter.RBS_CURVE_HEIGHT_PARAM),
        Diameter: Length(e, BuiltInParameter.RBS_CURVE_DIAMETER_PARAM),
        SystemTypeUniqueId: e is Duct && e.get_Parameter(BuiltInParameter.RBS_DUCT_SYSTEM_TYPE_PARAM)?.AsElementId() is { } system
            ? doc.GetElement(system)?.UniqueId
            : null,
        // Designer metadata and a duct's type are edits too (preland-astra-01 #4): Comments is the string Placement wrote
        // in its own unit (TK.Tag), never rewritten by Revit; a duct's DuctType is fixed at creation. Fitting symbols stay
        // out until a live drive proves them stable across commit (PlacementDraftMemberFingerprint).
        Comments: e.get_Parameter(BuiltInParameter.ALL_MODEL_INSTANCE_COMMENTS)?.AsString(),
        TypeUniqueId: e is Duct ? doc.GetElement(e.GetTypeId())?.UniqueId : null);

    // What MayReplace decides on: the record as conversion left it beside the members as they stand now.
    private static PlacementDraftSnapshot Snapshot(Document doc) {
        var draft = Find(doc);
        if (draft == null) return new PlacementDraftSnapshot(false, true, [], null, [], null, []);
        var converted = draft.Solve?.Converted;
        var recorded = converted?.Geometry is { Count: > 0 } geometry && geometry.All(g => g.Fingerprint != null)
            ? geometry.Select(g => new PlacementMemberState(g.Fingerprint!, g.Points)).ToList()
            : null;
        return new PlacementDraftSnapshot(
            Converted: converted != null || draft.Members.Any(m => m is not Duct { IsPlaceholder: true }),
            IdentityIntact: draft.Solve != null && draft.Digest == Digest(doc, draft.Solve, draft.Members),
            Owned: draft.Owned,
            Recorded: recorded,
            Present: draft.Members.Select(m => new PlacementMemberState(Fingerprint(doc, m), KeepProof.Geometry(m))).ToList(),
            RecordedJoints: converted?.Joints.Select(j => PlacementJoint.Of(j[0], j[1])).ToList(),
            PresentJoints: KeepProof.Joints(draft.Members).ToList());
    }

    /// <summary>Removes the current record's members and every genuine copy of a recorded placeholder, and returns the
    /// ids it deleted. Nothing else is deleted, whatever its tag. Only Cleanup() calls it directly: an explicit discard
    /// of the whole increment, edits included; every replacing call goes through <see cref="Replace" />.</summary>
    internal static (IReadOnlyList<ElementId> Owned, IReadOnlyList<ElementId> Copies) Clear(Document doc) {
        var draft = Find(doc);
        var owned = (draft?.Members ?? []).Select(e => e.Id).ToList();
        var copies = Copies(doc, draft).Select(e => e.Id).ToList();
        if (owned.Count + copies.Count > 0) doc.Delete([..owned, ..copies]);
        return (owned, copies);
    }

    /// <summary>Graduates the converted increment: proves it still stands (KeepProof), then retags exactly its recorded
    /// members and drops the record, so no later call can replace them. Refuses a placeholder draft, a missing record or
    /// any failed proof, leaving the increment recorded and replaceable.</summary>
    internal static int Keep(Document doc) => KeepMembers(doc).Members.Count;

    internal static (IReadOnlyList<Element> Members, PlacementKeepProof Proof) KeepMembers(Document doc) {
        var draft = Find(doc);
        if (draft?.Members.Any(m => m is Duct { IsPlaceholder: true }) == true)
            throw new PlacementRefusedException("KEEP refused: the draft is not converted. Commit() it first, then Keep().", failureKind: PlacementFailureKind.StaleDraft);
        if (draft?.Solve is not { } solve || draft.Owned.Count == 0)
            throw new PlacementRefusedException("KEEP refused: no converted increment is recorded. Commit() first, then Keep().", failureKind: PlacementFailureKind.StaleDraft);
        // Every recorded member, not only the survivors Find() returns: a member deleted since conversion refuses.
        var identityIntact = draft.Members.Length == draft.Owned.Count && draft.Digest == Digest(doc, solve, draft.Members);
        var proof = PlacementKeepRules.Decide(KeepProof.Read(doc, solve, draft.Owned, draft.Members, identityIntact)) switch {
            PlacementKeepDecision.Proven proven => proven.Proof,
            PlacementKeepDecision.Refused refused => throw new PlacementRefusedException(refused.Reason, failureKind: refused.Kind, blocker: refused.Blocker),
            var other => throw new InvalidOperationException($"Unknown keep decision {other}.")
        };
        foreach (var e in draft.Members) {
            var p = e.get_Parameter(BuiltInParameter.ALL_MODEL_INSTANCE_COMMENTS);
            if (p == null || p.IsReadOnly || !p.Set(TK.DoneMarker))
                throw new PlacementRefusedException($"KEEP: element {e.Id.Value()} cannot take the {TK.DoneMarker} tag (Comments missing or read-only).", failureKind: PlacementFailureKind.UnresolvedCheck);
        }
        if (!draft.Holder.DeleteEntity(Schema.Lookup(SchemaId)))
            throw new PlacementRefusedException("KEEP: the draft record could not be released.", failureKind: PlacementFailureKind.TransactionFailed);
        var stamp = Schema.Lookup(MemberSchemaId);
        if (stamp == null || draft.Members.Any(m => !m.DeleteEntity(stamp)))
            throw new PlacementRefusedException("KEEP: a member stamp could not be released.", failureKind: PlacementFailureKind.TransactionFailed);
        return (draft.Members, proof);
    }

    internal static Connector Target(Document doc, PathDto path) =>
        (doc.GetElement(path.TerminalId.ToElementId()) as FamilyInstance)?.MEPModel?.ConnectorManager?.Lookup(path.ConnectorId)
        ?? throw new PlacementRefusedException($"stale terminal {path.TerminalId}: re-solve the branch.", failureKind: PlacementFailureKind.StaleDraft);

    // The one holder whose own UniqueId is on its owned list. Copies carry the entity but fail that test; two genuine
    // holders cannot come from Placement, so they refuse every call instead of guessing which draft is current.
    private static Active? Find(Document doc) {
        if (Schema.Lookup(SchemaId) is not { } schema) return null;
        var records = new FilteredElementCollector(doc).WherePasses(new ExtensibleStorageFilter(SchemaId)).ToElements()
            .Select(e => Stored(e, schema)).Where(r => r != null && r.Owned.Contains(r.Holder.UniqueId)).ToList();
        if (records.Count > 1)
            throw new PlacementRefusedException(
                $"ambiguous draft: {records.Count} elements each hold a current draft record ({string.Join(", ", records.Select(r => r!.Holder.Id.Value()))}). Nothing was changed.");
        return records.SingleOrDefault();
    }

    private static Active? Stored(Element holder, Schema schema) {
        using var entity = holder.GetEntity(schema);
        if (!entity.IsValid()) return null;
        var owned = entity.Get<IList<string>>(OwnedField).ToArray();
        var members = owned.Select(id => holder.Document.GetElement(id)).Where(e => e != null)
            .OrderBy(e => e.UniqueId, StringComparer.Ordinal).ToArray();
        return new(holder, JsonConvert.DeserializeObject<SolveDto>(entity.Get<string>(SolveField), TK.Json),
            entity.Get<string>(DigestField), owned, members);
    }

    // Stamped placeholders outside the record. A genuine copy carries the stamp Revit cloned from a recorded member
    // of this draft's generation, in this document, under a UniqueId of its own. Any other stamped placeholder (from
    // another document or generation, or with no record left) is uncertain: refuse rather than guess. Unstamped
    // placeholders, a manually tagged one included, are never selected. Never a real duct or any other category.
    private static List<Duct> Copies(Document doc, Active? draft) {
        if (Schema.Lookup(MemberSchemaId) is not { } schema) return [];
        var key = PeDocumentIdentity.KeyOf(doc).Value;
        var generation = draft?.Solve?.Generation.ToString("D");
        var copies = new List<Duct>();
        var uncertain = new List<long>();
        foreach (var d in new FilteredElementCollector(doc).OfCategory(BuiltInCategory.OST_PlaceHolderDucts)
                     .WhereElementIsNotElementType().WherePasses(new ExtensibleStorageFilter(MemberSchemaId)).OfType<Duct>()) {
            if (draft != null && draft.Owned.Contains(d.UniqueId)) continue;
            using var stamp = d.GetEntity(schema);
            var original = stamp.Get<string>(OriginalField);
            if (draft != null && original != d.UniqueId && draft.Owned.Contains(original)
                && stamp.Get<string>(DocumentField) == key && stamp.Get<string>(GenerationField) == generation)
                copies.Add(d);
            else uncertain.Add(d.Id.Value());
        }
        if (uncertain.Count > 0)
            throw new PlacementRefusedException(
                $"uncertain draft pieces: placeholders {string.Join(", ", uncertain)} carry a Placement member stamp that " +
                "no current draft record accounts for (another document, another generation or a released record). " +
                "Nothing was changed. Delete them if they are drafts you no longer want, then re-run.");
        return copies;
    }

    private static string Digest(Document doc, SolveDto s, Element[] members) => PlacementDraftDigest.Compute(Binding(doc, s, members));

    private static PlacementDraftBinding Binding(Document doc, SolveDto s, Element[] members) {
        string? Identity(long id) => doc.GetElement(id.ToElementId())?.UniqueId;
        return new PlacementDraftBinding(
            DocumentKey: PeDocumentIdentity.KeyOf(doc).Value,
            Generation: s.Generation,
            LevelUniqueId: Identity(s.LevelId),
            SystemTypeUniqueId: Identity(s.SystemTypeId),
            Targets: s.Paths.Where(p => p.TerminalId != 0)
                .Select(p => new PlacementDraftTargetFingerprint(p.Key, Identity(p.TerminalId), p.ConnectorId, p.Connect, p.Occupied))
                .ToArray(),
            Members: members.Select(e => Fingerprint(doc, e)).ToArray());
    }

    // A size reads the same however the member is dragged; any resize changes its rounded text. Round ducts have no
    // width or height value, rectangular ducts no diameter and fittings neither, so a missing value binds as null.
    private static string? Length(Element e, BuiltInParameter size) =>
        e.get_Parameter(size) is { HasValue: true, StorageType: StorageType.Double } p
            ? p.AsDouble().ToString("F6", System.Globalization.CultureInfo.InvariantCulture) : null;

    private static Schema CreateSchema() {
        var builder = new SchemaBuilder(SchemaId);
        builder.SetSchemaName("PePlacementDraft");
        builder.SetReadAccessLevel(AccessLevel.Public);
        builder.SetWriteAccessLevel(AccessLevel.Public);
        builder.AddSimpleField(SolveField, typeof(string));
        builder.AddSimpleField(DigestField, typeof(string));
        builder.AddArrayField(OwnedField, typeof(string));
        return builder.Finish();
    }

    private static Schema CreateMemberSchema() {
        var builder = new SchemaBuilder(MemberSchemaId);
        builder.SetSchemaName("PePlacementMember");
        builder.SetReadAccessLevel(AccessLevel.Public);
        builder.SetWriteAccessLevel(AccessLevel.Public);
        builder.AddSimpleField(DocumentField, typeof(string));
        builder.AddSimpleField(GenerationField, typeof(string));
        builder.AddSimpleField(OriginalField, typeof(string));
        return builder.Finish();
    }
}

/// <summary>
///     Every mutating Placement call owns one unit: a SubTransaction inside the caller's open transaction
///     (a WriteTransaction script, whose host transaction rejects errors and never shows a modal dialog).
///     Placement never opens its own Transaction: one outside that host handling could resolve an error by
///     deleting what was just verified, or block the external-event queue on a dialog. Any exception, including
///     a refusal after conversion, rolls the unit back before it propagates, so the failing call leaves the same
///     model whether the script catches it or not. An escaped exception then ends the script, and the host rolls
///     back the whole script, including earlier calls.
/// </summary>
internal static class DraftUnit {
    internal static T Run<T>(Document doc, string name, Func<T> body) {
        if (!doc.IsModifiable)
            throw new PlacementRefusedException("Placement writes run in a WriteTransaction script.");
        using var sub = new SubTransaction(doc);
        return Own(name, sub.Start, sub.Commit, sub.RollBack, sub.GetStatus, body);
    }

    private static T Own<T>(string name, Func<TransactionStatus> start, Func<TransactionStatus> commit,
        Func<TransactionStatus> rollBack, Func<TransactionStatus> status, Func<T> body) {
        if (start() != TransactionStatus.Started)
            throw new PlacementRefusedException($"{name}: Revit could not start the placement unit.");
        try {
            var result = body();
            if (commit() != TransactionStatus.Committed)
                throw new PlacementRefusedException($"{name}: Revit did not commit the placement unit.");
            return result;
        } catch (Exception failure) {
            if (status() == TransactionStatus.Started) _ = rollBack();
            if (failure is PlacementRefusedException) throw;
            throw new PlacementRefusedException($"{name} refused and rolled back: {failure.Message} Prior draft retained.", failure);
        }
    }
}
