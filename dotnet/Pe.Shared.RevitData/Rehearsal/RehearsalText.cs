using System.Reflection;
using System.Text.RegularExpressions;

namespace Pe.Shared.RevitData.Rehearsal;

/// <summary>
///     Free text about a rehearsal, on the paths where the host cannot re-spell it: a failed step's
///     exception, which leaves Revit with no outcome and so no created set, and the add-in log, which the
///     host serves verbatim (<c>logs.tail</c>). An outcome's text is spelled by the host as it comes in
///     (<c>trial:&lt;run&gt;:…</c>); this only removes what the host would have spelled.
/// </summary>
public static class RehearsalText {
    /// <summary>What stands in for an element the trial created, which rollback has removed.</summary>
    public const string CreatedElement = "<element this rehearsal created>";

    /// <summary>
    ///     Replaces each exact created UniqueId (any letter case) and each exact, word-bounded created
    ///     ElementId token with <see cref="CreatedElement" />. Other numbers, and digits inside longer
    ///     tokens, stay as written.
    /// </summary>
    public static string RedactCreated(string text, IReadOnlyCollection<string> createdUniqueIds,
        IReadOnlyCollection<long> createdElementIds) {
        var uniqueIds = createdUniqueIds.Where(u => u.Length > 0).Select(Regex.Escape).ToArray();
        var elementIds = createdElementIds.Select(id => id.ToString(System.Globalization.CultureInfo.InvariantCulture))
            .ToArray();
        if (uniqueIds.Length == 0 && elementIds.Length == 0) return text;
        var alternatives = new List<string>();
        if (uniqueIds.Length > 0) alternatives.Add($"(?:{string.Join("|", uniqueIds)})");
        if (elementIds.Length > 0)
            alternatives.Add($@"(?<![\w.#-])(?:{string.Join("|", elementIds)})(?![\w-]|\.\d)");
        return Regex.Replace(text, string.Join("|", alternatives), CreatedElement,
            RegexOptions.IgnoreCase | RegexOptions.CultureInvariant);
    }

    /// <summary>
    ///     <paramref name="error" /> with its message redacted, as the same exception type, so the wire
    ///     reports the same verdict and code whatever its text said (a placement refusal stays one, a 4xx
    ///     bridge refusal stays a refusal, a cancellation stays a cancellation). The same instance when its
    ///     message names no created element (rethrow it in place to keep its stack).
    ///     The copy is built by the type's widest public constructor that takes a <c>message</c>: each other
    ///     parameter is read from the original's property of the same name (a bridge exception's status
    ///     code and issues), or left at its default. An inner exception is never carried: its text is
    ///     unredacted. A type no constructor can rebuild becomes <see cref="RehearsalRedactedException" />,
    ///     which carries the original type's name as its code.
    /// </summary>
    public static Exception Redacted(Exception error, IReadOnlyCollection<string> createdUniqueIds,
        IReadOnlyCollection<long> createdElementIds) {
        var message = RedactCreated(error.Message, createdUniqueIds, createdElementIds);
        if (message == error.Message) return error;
        var type = error.GetType();
        var properties = type.GetProperties(BindingFlags.Public | BindingFlags.Instance);
        object? From(ParameterInfo p) {
            if (p.Name == "message") return message;
            if (typeof(Exception).IsAssignableFrom(p.ParameterType)) return null;
            var source = properties.FirstOrDefault(q =>
                string.Equals(q.Name, p.Name, StringComparison.OrdinalIgnoreCase) &&
                p.ParameterType.IsAssignableFrom(q.PropertyType));
            if (source is not null)
                return source.GetValue(error) is string text
                    ? RedactCreated(text, createdUniqueIds, createdElementIds)
                    : source.GetValue(error);
            return p.HasDefaultValue ? p.DefaultValue : Missing.Value;
        }
        foreach (var ctor in type.GetConstructors().OrderByDescending(c => c.GetParameters().Length)) {
            var parameters = ctor.GetParameters();
            if (!parameters.Any(p => p.Name == "message" && p.ParameterType == typeof(string))) continue;
            var args = parameters.Select(From).ToArray();
            if (args.Any(a => a == Missing.Value)) continue;
            try {
                return (Exception)ctor.Invoke(args);
            } catch (TargetInvocationException) {
            }
        }
        return new RehearsalRedactedException(type.Name, message);
    }

    /// <summary>
    ///     How the add-in log names a rehearsal failure: the exception's type and redacted message, and its
    ///     stack (frames carry no message), never the raw message.
    /// </summary>
    public static string ForLog(Exception error, IReadOnlyCollection<string> createdUniqueIds,
        IReadOnlyCollection<long> createdElementIds) =>
        $"{error.GetType().FullName}: {RedactCreated(error.Message, createdUniqueIds, createdElementIds)}{Environment.NewLine}{error.StackTrace}";
}

/// <summary>
///     A rehearsal step's failure whose type no constructor could rebuild with a redacted message: it
///     carries that type's name, which the wire reports as the failure's code (<c>SdkOperationReply</c>).
/// </summary>
public sealed class RehearsalRedactedException(string originalType, string message) : Exception(message) {
    public string OriginalType { get; } = originalType;
}
