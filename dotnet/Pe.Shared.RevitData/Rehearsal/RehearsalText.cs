using System.Reflection;
using System.Text.RegularExpressions;

namespace Pe.Shared.RevitData.Rehearsal;

public static class RehearsalText {
    public const string CreatedElement = "<element this rehearsal created>";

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

    public static string ForLog(Exception error, IReadOnlyCollection<string> createdUniqueIds,
        IReadOnlyCollection<long> createdElementIds) =>
        $"{error.GetType().FullName}: {RedactCreated(error.Message, createdUniqueIds, createdElementIds)}{Environment.NewLine}{error.StackTrace}";
}

public sealed class RehearsalRedactedException(string originalType, string message) : Exception(message) {
    public string OriginalType { get; } = originalType;
}
