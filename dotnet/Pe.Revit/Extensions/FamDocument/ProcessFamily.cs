using Autodesk.Revit.DB.Events;
using Pe.Revit.Failures;
using Pe.Revit.Tasks;
using UIFrameworkServices;

namespace Pe.Revit.Extensions.FamDocument;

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

    public static Document OpenFamilyForEdit(this Document source, Family family, ICollection<(bool IsError, string Message)> diagnostics) =>
        source.HandleFamilyCopyFailures(family, () => source.EditFamily(family), diagnostics);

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

    public static FamilyDocument EnsureDefaultType(this FamilyDocument famDoc) {
        var fm = famDoc.FamilyManager;

        var emptyNameFamilyType =
            fm.Types.Cast<FamilyType>().FirstOrDefault(type => string.IsNullOrWhiteSpace(type.Name));

        var hasOnlyOneEmptyName = fm.Types.Size == 1 && emptyNameFamilyType != null;
        if (fm.Types.Size != 0 && !hasOnlyOneEmptyName) return famDoc;

        using var trans = new Transaction(famDoc, "Create Default Family Type");
        _ = trans.Start();
        var defaultType = fm.NewType("Default");
        fm.CurrentType = defaultType;
        _ = trans.Commit();

        return famDoc;
    }

    public static FamilyDocument Process<TContext, TOutput>(
        this FamilyDocument famDoc,
        TContext context,
        Func<FamilyDocument, TContext, List<TOutput>>[] callbacks,
        out List<TOutput> results,
        IReadOnlyList<string>? transactionNames = null,
        Action<string, IReadOnlyList<(bool IsError, string Message)>>? onCommitDiagnostics = null,
        bool suppressWarnings = false
    ) {
        results = new List<TOutput>();
        for (var callbackIndex = 0; callbackIndex < callbacks.Length; callbackIndex++) {
            var callback = callbacks[callbackIndex];
            var transactionName = callbackIndex < (transactionNames?.Count ?? 0)
                ? transactionNames![callbackIndex]
                : "Execute Operations";
            using var trans = new Transaction(famDoc, transactionName);
            _ = trans.Start();
            var commitDiagnostics = new List<(bool IsError, string Message)>();

            if (suppressWarnings) {
                var failureOptions = trans.GetFailureHandlingOptions();
                failureOptions.SetFailuresPreprocessor(PeToolsFailureHandling.CreatePreprocessor(commitDiagnostics));
                failureOptions.SetForcedModalHandling(false);
                trans.SetFailureHandlingOptions(failureOptions);
            }

            void OnFailuresProcessing(object? _, FailuresProcessingEventArgs args) {
                var accessor = args.GetFailuresAccessor();
                if (accessor == null || accessor.GetDocument()?.Equals(famDoc.Document) != true)
                    return;

                foreach (var failureMessage in accessor.GetFailureMessages()) {
                    var severity = failureMessage.GetSeverity();
                    if (suppressWarnings && severity == FailureSeverity.Warning)
                        continue;

                    var description = DescribeFailure(failureMessage);
                    commitDiagnostics.Add((severity != FailureSeverity.Warning, description));
                }
            }

            famDoc.Document.Application.FailuresProcessing += OnFailuresProcessing;
            try {
                results.AddRange(callback(famDoc, context));
                _ = trans.Commit();
            } finally {
                famDoc.Document.Application.FailuresProcessing -= OnFailuresProcessing;
            }

            if (commitDiagnostics.Count == 0)
                continue;

            onCommitDiagnostics?.Invoke(
                transactionName,
                commitDiagnostics);
        }

        return famDoc;
    }

    private static string DescribeFailure(FailureMessageAccessor failureMessage) {
        var description = failureMessage.GetDescriptionText();
        var failureGuid = failureMessage.GetFailureDefinitionId().Guid;
        if (string.IsNullOrWhiteSpace(description))
            return failureGuid.ToString();

        return $"{description} [{failureGuid}]";
    }

    public static FamilyDocument ProcessAndSaveVariant<TOutput>(
        this FamilyDocument famDoc,
        string outputDirectory,
        string suffix,
        Func<FamilyDocument, List<TOutput>> callback,
        out List<TOutput> result
    ) {
        var originalFamPath = famDoc.PathName;
        var originalFamilyName = Path.GetFileNameWithoutExtension(famDoc.Document.Title);
        var createdFamPath = Path.Combine(outputDirectory, $"{originalFamilyName}{suffix}.rfa");

        using var tGroup = new TransactionGroup(famDoc, "Process And Save Variant");
        _ = tGroup.Start();
        result = callback.Invoke(famDoc);
        _ = tGroup.Assimilate();

        famDoc.SaveAs(createdFamPath,
            new SaveAsOptions { OverwriteExistingFile = true, Compact = true, MaximumBackups = 1 });

        QuickAccessToolBarService.performMultipleUndoRedoOperations(true, 1);

        if (!string.IsNullOrWhiteSpace(originalFamPath))
            famDoc.SaveAs(originalFamPath, new SaveAsOptions { OverwriteExistingFile = true, Compact = true });

        return famDoc;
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
