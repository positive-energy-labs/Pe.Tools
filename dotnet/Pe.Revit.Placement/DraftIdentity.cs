using Autodesk.Revit.DB.ExtensibleStorage;
using Newtonsoft.Json;
using Pe.Revit.Loader.Documents;
using System.Security.Cryptography;

namespace Pe.Revit.Placement;

/// <summary>A Placement call refused and rolled its own unit back: the model holds the exact prior draft.</summary>
public sealed class PlacementRefusedException(string message, Exception? inner = null)
    : InvalidOperationException(message, inner);

/// <summary>
///     The draft is the tagged members in the model; this binds its solve record to them in the same
///     undo unit. Identity is (document key, solve generation, level, ordered member UniqueIds + marks +
///     live size + live system type, target connector (UniqueId, connector id), connection intent). A drag
///     changes geometry, not identity; a resize or a System Type change does, because Clearance sizes every
///     run from the solve and the system refusal reads the solve's system. Save As re-keys the document and a
///     copied tag adds a member, so both break it. Derived report text is not bound, so a draft restored by
///     Revit Undo still validates.
/// </summary>
internal static class DraftIdentity {
    private static readonly Guid SchemaId = new("7fb1fb54-f012-47f8-9601-e31913164b41");
    private const string SolveField = "Solve", DigestField = "Digest";

    /// <summary>Binds <paramref name="solve" /> to the tagged members now in the model (placeholders before
    /// conversion, real ducts after). Call inside the unit that created those members.</summary>
    internal static void Record(Document doc, SolveDto solve) {
        if (solve.Generation == Guid.Empty) solve.Generation = Guid.NewGuid();
        var members = Members(doc);
        if (members.Length == 0) throw new PlacementRefusedException("No tagged draft member can hold the solve record.");
        // Schema registration is session-wide and outlives a rolled-back unit; only the entity is undone.
        var schema = Schema.Lookup(SchemaId) ?? CreateSchema();
        using var entity = new Entity(schema);
        entity.Set(SolveField, JsonConvert.SerializeObject(solve, TK.Json));
        entity.Set(DigestField, Digest(doc, solve, members));
        members[0].SetEntity(entity);
    }

    /// <summary>The solve record bound to the current draft or converted increment, or null. Comparison only.</summary>
    internal static SolveDto? Read(Document doc) =>
        Members(doc) is { Length: > 0 } members ? Stored(members[0]).Solve : null;

    /// <summary>The live draft's solve record, refused unless its identity still holds.</summary>
    internal static SolveDto Require(Document doc, Level level) {
        var members = Members(doc);
        if (members.Length == 0)
            throw new PlacementRefusedException("No draft in the model. Call Solve() or a verbs Commit() first.");
        if (members[0] is Duct { IsPlaceholder: false })
            throw new PlacementRefusedException("Draft already converted. Call Keep() to retain it or Solve() to replace it.");
        var (solve, digest) = Stored(members[0]);
        if (solve?.Incomplete is { } incomplete) throw new PlacementRefusedException("Incomplete draft. " + incomplete);
        if (solve == null || solve.LevelId != level.Id.Value() || TK.MarkerElements(doc).Count != members.Length
            || digest != Digest(doc, solve, members))
            throw new PlacementRefusedException(
                "stale draft: document, level, solve, terminal or tagged members changed. Re-run Solve() before Commit().");
        return solve;
    }

    internal static Connector Target(Document doc, PathDto path) =>
        (doc.GetElement(path.TerminalId.ToElementId()) as FamilyInstance)?.MEPModel?.ConnectorManager?.Lookup(path.ConnectorId)
        ?? throw new PlacementRefusedException($"stale terminal {path.TerminalId}: re-solve the branch.");

    // Placeholders while drafting, real ducts once converted; never a mix in a valid draft.
    private static Duct[] Members(Document doc) {
        var placeholders = TK.MarkerPlaceholders(doc);
        return (placeholders.Count > 0 ? placeholders : TK.MarkerRealDucts(doc))
            .OrderBy(d => d.UniqueId, StringComparer.Ordinal).ToArray();
    }

    private static (SolveDto? Solve, string? Digest) Stored(Element member) {
        if (Schema.Lookup(SchemaId) is not { } schema) return (null, null);
        using var entity = member.GetEntity(schema);
        if (!entity.IsValid()) return (null, null);
        return (JsonConvert.DeserializeObject<SolveDto>(entity.Get<string>(SolveField), TK.Json), entity.Get<string>(DigestField));
    }

    private static string Digest(Document doc, SolveDto s, Duct[] members) {
        string? Identity(long id) => doc.GetElement(id.ToElementId())?.UniqueId;
        var binding = new {
            Document = PeDocumentIdentity.KeyOf(doc).Value, s.Generation, Level = Identity(s.LevelId),
            System = Identity(s.SystemTypeId),
            Targets = s.Paths.Where(p => p.TerminalId != 0)
                .Select(p => new { p.Key, Terminal = Identity(p.TerminalId), p.ConnectorId, p.Connect, p.Occupied }),
            Members = members.Select(d => new {
                d.UniqueId, Mark = d.get_Parameter(BuiltInParameter.ALL_MODEL_MARK)?.AsString(), d.IsPlaceholder,
                Width = Length(d, BuiltInParameter.RBS_CURVE_WIDTH_PARAM),
                Height = Length(d, BuiltInParameter.RBS_CURVE_HEIGHT_PARAM),
                Diameter = Length(d, BuiltInParameter.RBS_CURVE_DIAMETER_PARAM),
                System = d.get_Parameter(BuiltInParameter.RBS_DUCT_SYSTEM_TYPE_PARAM)?.AsElementId() is { } system
                    ? Identity(system.Value()) : null
            })
        };
        using var hash = SHA256.Create();
        return Convert.ToBase64String(hash.ComputeHash(Encoding.UTF8.GetBytes(JsonConvert.SerializeObject(binding, TK.Json))));
    }

    // A size reads the same however the member is dragged; any resize changes its rounded text. Round ducts have no
    // width or height value and rectangular ducts no diameter, so a missing value binds as null on both sides.
    private static string? Length(Duct d, BuiltInParameter size) =>
        d.get_Parameter(size) is { HasValue: true } p ? p.AsDouble().ToString("F6", System.Globalization.CultureInfo.InvariantCulture) : null;

    private static Schema CreateSchema() {
        var builder = new SchemaBuilder(SchemaId);
        builder.SetSchemaName("PePlacementDraft");
        builder.SetReadAccessLevel(AccessLevel.Public);
        builder.SetWriteAccessLevel(AccessLevel.Public);
        builder.AddSimpleField(SolveField, typeof(string));
        builder.AddSimpleField(DigestField, typeof(string));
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
