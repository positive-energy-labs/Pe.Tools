using Pe.Revit.Extensions.FamDocument;
using Pe.Revit.Rfa;
using Pe.Shared.Product;
using Serilog;

namespace Pe.Revit.Global.Lib;

public static class FamilyLabels {
    private static readonly Lazy<Dictionary<long, string[]>> BuiltInNames = new(() =>
        Enum.GetNames(typeof(BuiltInParameter))
            .GroupBy(name => Convert.ToInt64(Enum.Parse(typeof(BuiltInParameter), name)))
            .ToDictionary(g => g.Key, g => g.OrderBy(name => name, StringComparer.Ordinal).ToArray()));

    public static IReadOnlyList<string> BuiltInParameterNames(long id) =>
        BuiltInNames.Value.TryGetValue(id, out var names) ? names : [];

    public static Result<IReadOnlyList<RfaLabel>> ReadLabels(this Family family) {
        var source = family.Document;
        if (source.IsFamilyDocument && source.OwnerFamily?.Id == family.Id)
            return new InvalidOperationException($"'{family.Name}' is this document's own family; read its .rfa with RfaLabels.Read.");
        if (!family.IsEditable)
            return new InvalidOperationException($"'{family.Name}' is not editable (in-place or system family).");

        var directory = Path.Combine(ProductRuntimeLayout.Current.ScratchPath, "pe-rfa-labels", Guid.NewGuid().ToString("N"));
        var path = Path.Combine(directory, "family.rfa");
        var watch = Stopwatch.StartNew();
        try {
            _ = Directory.CreateDirectory(directory);
            var diagnostics = new List<(bool IsError, string Message)>();
            _ = source.ReadFamilyCopy(family, copy => {
                copy.SaveAs(path, new SaveAsOptions { OverwriteExistingFile = true, MaximumBackups = 1 });
                return true;
            }, diagnostics);
            var saved = watch.ElapsedMilliseconds;
            var result = RfaLabels.Read(path, BuiltInParameterNames);
            Log.Debug("FamilyLabels: {Family} edit+save {SaveMs} ms, read {ReadMs} ms", family.Name, saved, watch.ElapsedMilliseconds - saved);
            return result;
        } catch (Exception exception) {
            return new InvalidOperationException($"Reading the labels of '{family.Name}' failed: {exception.Message}", exception);
        } finally {
            try {
                if (Directory.Exists(directory)) Directory.Delete(directory, true);
            } catch (Exception exception) {
                Log.Warning(exception, "FamilyLabels: could not delete the temp copy {Directory}", directory);
            }
        }
    }

    public static Result<ProjectLabels> ReadFamilyLabels(this Document project, Func<string, bool>? family = null) {
        if (project.IsFamilyDocument) return new InvalidOperationException($"'{project.Title}' is a family document; read its families with Family.ReadLabels.");
        var include = family ?? (_ => true);
        var why = FileRouteRefusal(project);
        if (why == null) {
            var watch = Stopwatch.StartNew();
            var (labels, error) = RfaLabels.ReadProject(project.PathName, BuiltInParameterNames, include);
            if (error == null) {
                Log.Debug("FamilyLabels: {Project} read from its file in {Ms} ms ({Families} families)", project.Title, watch.ElapsedMilliseconds, labels!.Families.Count);
                return labels;
            }
            why = $"the project file did not read: {error.Message}";
        }
        Log.Information("FamilyLabels: {Project} read per family through EditFamily: {Why}", project.Title, why);

        var families = new List<ProjectFamilyLabels>();
        var diagnostics = new List<string> { $"per-family read: {why}" };
        foreach (var f in new FilteredElementCollector(project).OfClass(typeof(Family)).Cast<Family>()
                     .Where(f => !f.IsInPlace && f.IsEditable && include(f.Name)).OrderBy(f => f.Name, StringComparer.Ordinal)) {
            var (labels, error) = f.ReadLabels();
            if (error != null) diagnostics.Add($"Family '{f.Name}' ({f.Id.Value()}): {error.Message}");
            else families.Add(new ProjectFamilyLabels(f.Name, f.Id.Value(), null, labels!));
        }
        return new ProjectLabels(null, families, diagnostics);
    }

    private static string? FileRouteRefusal(Document project) {
        if (project.IsModelInCloud) return "a cloud model (its local cache file is not reachable through the API)";
        if (project.IsModified) return "the document has unsaved changes";
        if (string.IsNullOrEmpty(project.PathName) || !File.Exists(project.PathName)) return "the document has no local file";
        var (file, error) = RfaLabels.ReadVersion(project.PathName);
        if (error != null) return $"the file's version does not read: {error.Message}";
        var open = Document.GetDocumentVersion(project);
        if (open == null) return "Revit reports no document version";
        if (open.VersionGUID != file!.VersionGuid || open.NumberOfSaves != file.Saves)
            return $"the file is version {file.VersionGuid}/{file.Saves}, the document {open.VersionGUID}/{open.NumberOfSaves}";
        return null;
    }
}
