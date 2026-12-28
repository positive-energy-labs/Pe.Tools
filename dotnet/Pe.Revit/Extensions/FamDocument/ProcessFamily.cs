using Pe.Revit.Failures;
using Pe.Revit.Public.Db;

namespace Pe.Revit.Extensions.FamDocument;

public sealed class FamilyAlreadyOpenException(string family) : InvalidOperationException(
    $"'{family}' is open in Revit. Close it there, or release it if Pe holds a temporary copy, then try again.");

public static class FamilyDocumentProcessFamily {
    public static string LoadFailureText(IEnumerable<string> postedMessages) {
        var messages = postedMessages.Distinct(StringComparer.Ordinal).ToList();
        return messages.Count == 0
            ? "Family loading failed."
            : $"Family loading failed: {string.Join("; ", messages)}";
    }

    public static T ReadFamilyCopy<T>(this Document source, Family family, Func<FamilyDocument, T> read,
        ICollection<(bool IsError, string Message)> diagnostics) {
        if (source == null) throw new ArgumentNullException(nameof(source));
        if (family == null) throw new ArgumentNullException(nameof(family));
        if (read == null) throw new ArgumentNullException(nameof(read));
        if (diagnostics == null) throw new ArgumentNullException(nameof(diagnostics));
        if (source.IsFamilyDocument && source.OwnerFamily?.Id == family.Id)
            return read(new FamilyDocument(source));

        Document? copy = null;
        try {
            copy = source.OpenFamilyForEdit(family, diagnostics);
            return read(new FamilyDocument(copy));
        } finally {
            if (copy != null) _ = copy.Close(false);
        }
    }

    public static Document OpenFamilyForEdit(this Document source, Family family, ICollection<(bool IsError, string Message)> diagnostics) {
        var (document, wasOpen) = source.HandleFamilyCopyFailures(family, () => source.EditFamilyOrFindOpen(family), diagnostics);
        return wasOpen ? throw new FamilyAlreadyOpenException(family.Name) : document;
    }

    public static (Document Document, bool WasOpen) EditFamilyOrFindOpen(this Document source, Family family) {
        var open = source.Application.Documents.Cast<Document>().ToList();
        var document = source.EditFamily(family);
        return (document, open.Any(document.Equals));
    }

    public static T HandleFamilyCopyFailures<T>(this Document source, Family family, Func<T> open,
        ICollection<(bool IsError, string Message)> diagnostics) {
        var firstDiagnostic = diagnostics.Count;
        T result;
        try {
            result = RevitFailureScope.Execute(source,
                accessor => PeToolsFailureHandling.RejectUnsafeFamilyCopyFailures(accessor, diagnostics), open,
                failureDocument => failureDocument.IsFamilyDocument &&
                                   string.IsNullOrEmpty(failureDocument.PathName) &&
                                   string.Equals(failureDocument.Title, $"{family.Name}.rfa",
                                       StringComparison.OrdinalIgnoreCase));
        } catch (Exception exception) when (diagnostics.Skip(firstDiagnostic).Any(diagnostic => diagnostic.IsError)) {
            throw new InvalidOperationException(
                $"EditFamily refused '{family.Name}': {string.Join("; ", diagnostics.Skip(firstDiagnostic).Where(diagnostic => diagnostic.IsError).Select(error => error.Message))}", exception);
        }
        var errors = diagnostics.Skip(firstDiagnostic).Where(diagnostic => diagnostic.IsError).ToList();
        if (errors.Count > 0)
            throw new InvalidOperationException(
                $"EditFamily refused '{family.Name}': {string.Join("; ", errors.Select(error => error.Message))}");
        return result;
    }

    public static FamilyDocument GetFamilyDocument(this Document doc) {
        if (doc.IsFamilyDocument) return new FamilyDocument(doc);
        throw new InvalidOperationException("Document is not a family document");
    }

    public static FamilyDocument SaveToPaths(
        this FamilyDocument famDoc,
        Func<FamilyDocument, List<string>> getSavePaths
    ) {
        var savePaths = getSavePaths(famDoc)
            .Where(path => !string.IsNullOrWhiteSpace(path))
            .Distinct(StringComparer.OrdinalIgnoreCase)
            .ToList();
        if (savePaths.Count == 0) return famDoc;

        foreach (var fullSavePath in savePaths) {
            var saveDirectory = Path.GetDirectoryName(fullSavePath);
            if (string.IsNullOrWhiteSpace(saveDirectory))
                throw new InvalidOperationException($"Save path '{fullSavePath}' does not contain a valid directory.");

            if (!Directory.Exists(saveDirectory))
                _ = Directory.CreateDirectory(saveDirectory);

            var saveOptions = new SaveAsOptions { OverwriteExistingFile = true, Compact = true, MaximumBackups = 1 };
            famDoc.SaveAs(fullSavePath, saveOptions);
        }

        return famDoc;
    }

}

public class DefaultFamilyLoadOptions : IFamilyLoadOptions {
    public bool OnFamilyFound(
        bool familyInUse,
        out bool overwriteParameterValues) {
        overwriteParameterValues = true;
        return true;
    }

    public bool OnSharedFamilyFound(
        Family sharedFamily,
        bool familyInUse,
        out FamilySource source,
        out bool overwriteParameterValues) {
        source = FamilySource.Project;
        overwriteParameterValues = true;
        return true;
    }
}
