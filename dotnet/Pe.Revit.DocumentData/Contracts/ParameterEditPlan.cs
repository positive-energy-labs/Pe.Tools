using System.ComponentModel;
using System.Runtime.Serialization;
using Newtonsoft.Json;
using Newtonsoft.Json.Converters;

namespace Pe.Shared.RevitData;

[Description("The closed set of reasons ParameterEditPlan refuses an edit; the prose stays the refusal's message.")]
[JsonConverter(typeof(StringEnumConverter))]
public enum EditRefusalCode {
    [EnumMember(Value = "target-evidence-stale")] TargetEvidenceStale,
    [EnumMember(Value = "target-evidence-missing")] TargetEvidenceMissing,
    [EnumMember(Value = "target-unresolved")] TargetUnresolved,
    [EnumMember(Value = "admission-group-refused")] AdmissionGroupRefused,
    [EnumMember(Value = "alias-conflict")] AliasConflict,
    [EnumMember(Value = "read-only")] ReadOnly,
    [EnumMember(Value = "ambiguous-parameter-name")] AmbiguousParameterName,
    [EnumMember(Value = "element-reference-mismatch")] ElementReferenceMismatch,
    [EnumMember(Value = "locked-group")] LockedGroup,
    [EnumMember(Value = "invalid-value")] InvalidValue,
    [EnumMember(Value = "invalid-unit")] InvalidUnit,
    [EnumMember(Value = "ambiguous-bare-number")] AmbiguousBareNumber,
    [EnumMember(Value = "cannot-clear")] CannotClear,
    [EnumMember(Value = "revit-rejected")] RevitRejected,
    [EnumMember(Value = "document-mismatch")] DocumentMismatch
}

public static class ParameterEditPlan {
    public enum Evidence {
        Required,
        IfGiven
    }

    public sealed record Edit(int Group, ParameterValueEdit Value, ParameterTarget? Current, string? Refusal = null);

    public sealed record Write(int Edit, IReadOnlyList<int> Edits, int Component);

    public sealed record Refusal(EditRefusalCode Code, string Message, EditRefusalCode? Cause = null);

    public sealed record Plan(IReadOnlyList<Refusal?> Refusals, IReadOnlyList<Write> Writes);

    public const string MissingExpected =
        "A wet run needs expected target evidence per edit; read it as Current with a dry run first.";
    public const string GroupRefused = "Nothing in this admission group was written: ";
    public const string AliasConflict =
        "Conflicting edits alias the same native parameter; nothing in the connected alias group was written.";

    public static Plan Build(IReadOnlyList<Edit> edits, Evidence evidence) {
        var refusals = edits.Select(edit => edit.Refusal is { } resolver ? new Refusal(EditRefusalCode.TargetUnresolved, resolver) : Judge(edit, evidence)).ToArray();

        foreach (var group in Enumerable.Range(0, edits.Count).GroupBy(index => edits[index].Group)) {
            var causes = group.Select(index => refusals[index]).OfType<Refusal>().OrderBy(cause => cause.Message, StringComparer.Ordinal).ToList();
            if (causes.Count == 0) continue;
            var sibling = new Refusal(EditRefusalCode.AdmissionGroupRefused,
                GroupRefused + causes[0].Message + (causes.Count > 1 ? $" (+{causes.Count - 1} more refused)" : ""), causes[0].Code);
            foreach (var index in group) refusals[index] ??= sibling;
        }

        var live = Enumerable.Range(0, edits.Count).Where(index => refusals[index] == null).ToList();
        var components = new UnionFind();
        foreach (var byTarget in live.GroupBy(index => Key(edits[index].Current!)))
            foreach (var index in byTarget.Skip(1))
                components.Union(edits[index].Group, edits[byTarget.First()].Group);
        foreach (var component in live.GroupBy(index => components.Find(edits[index].Group))) {
            if (component.Select(index => Payload(edits[index].Value)).Distinct().Count() <= 1) continue;
            foreach (var index in component) refusals[index] = new Refusal(EditRefusalCode.AliasConflict, AliasConflict);
        }

        var writes = Enumerable.Range(0, edits.Count).Where(index => refusals[index] == null)
            .GroupBy(index => Key(edits[index].Current!))
            .Select(byTarget => new Write(byTarget.First(), byTarget.ToList(), components.Find(edits[byTarget.First()].Group)))
            .ToList();
        return new Plan(refusals, writes);
    }

    private static Refusal? Judge(Edit edit, Evidence evidence) {
        if (edit.Current == null) return new Refusal(EditRefusalCode.TargetUnresolved, $"Target element {edit.Value.ElementId} did not resolve.");
        if (edit.Value.Expected is not { } expected) return evidence == Evidence.IfGiven ? null : new Refusal(EditRefusalCode.TargetEvidenceMissing, MissingExpected);
        return SameEvidence(expected, edit.Current) ? null : new Refusal(EditRefusalCode.TargetEvidenceStale, Stale(expected, edit.Current));
    }

    private static bool SameEvidence(ParameterTarget expected, ParameterTarget current) =>
        expected.UniqueId == current.UniqueId && expected.ParameterId == current.ParameterId &&
        expected.Scope == current.Scope &&
        (expected.DocumentKey == null || expected.DocumentKey == current.DocumentKey) &&
        (expected.Identity == null || expected.Identity.Key == current.Identity?.Key) &&
        expected.ParameterName == current.ParameterName && expected.StorageType == current.StorageType &&
        expected.IsReadOnly == current.IsReadOnly && expected.HasValue == current.HasValue &&
        expected.RawValue == current.RawValue;

    public static string Stale(ParameterTarget expected, ParameterTarget current) {
        var moved = new List<string>();
        void Check<T>(string field, T was, T now) {
            if (!EqualityComparer<T>.Default.Equals(was, now)) moved.Add($"{field} expected {Show(was)}, now {Show(now)}");
        }
        Check("uniqueId", expected.UniqueId, current.UniqueId);
        Check("parameterId", expected.ParameterId, current.ParameterId);
        Check("scope", expected.Scope, current.Scope);
        if (expected.DocumentKey != null) Check("documentKey", expected.DocumentKey, current.DocumentKey);
        if (expected.Identity != null) Check("identity", expected.Identity.Key, current.Identity?.Key);
        Check("parameterName", expected.ParameterName, current.ParameterName);
        Check("storageType", expected.StorageType, current.StorageType);
        Check("isReadOnly", expected.IsReadOnly, current.IsReadOnly);
        Check("hasValue", expected.HasValue, current.HasValue);
        Check("value", expected.RawValue, current.RawValue);
        return $"Expected target evidence is stale: element {current.ElementId} '{current.ParameterName ?? current.ParameterId.ToString()}' " +
               $"changed since review ({string.Join("; ", moved)}).";
    }

    private static string Show<T>(T value) => value switch { null => "null", string text => $"'{text}'", _ => value.ToString()! };

    private static (string UniqueId, long? Fallback, long ParameterId) Key(ParameterTarget target) =>
        (target.UniqueId, string.IsNullOrEmpty(target.UniqueId) ? target.ElementId : null, target.ParameterId);

    private static (string?, string?, bool, bool) Payload(ParameterValueEdit edit) => (edit.Value, edit.Unit, edit.RawInternal, edit.Clear);

    private sealed class UnionFind {
        private readonly Dictionary<int, int> parent = [];

        public int Find(int group) {
            if (!this.parent.TryGetValue(group, out var up) || up == group) return group;
            return this.parent[group] = this.Find(up);
        }

        public void Union(int a, int b) => this.parent[this.Find(a)] = this.Find(b);
    }
}
