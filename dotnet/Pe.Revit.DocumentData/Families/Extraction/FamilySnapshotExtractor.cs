using Pe.Revit.Parameters;
using Pe.Revit.DocumentData.Parameters;
using Pe.Revit.Extensions.FamDocument;
using Pe.Revit.Extensions.ProjDocument;
using Pe.Shared.RevitData;
using Pe.Shared.RevitData.Families;
using Newtonsoft.Json.Linq;
using System.Reflection;

namespace Pe.Revit.DocumentData.Families.Extraction;

public static class FamilySnapshotExtractor {
    public static AuthoredFamilySnapshot ExtractFromFamilyDocument(Document familyDocument) {
        var famDoc = new FamilyDocument(familyDocument);
        var issues = new List<RevitDataIssue>();
        var parameters = ExtractParameters(famDoc, issues, out var typeNames);

        return new AuthoredFamilySnapshot(
            FamilyId: -1,
            FamilyUniqueId: string.Empty,
            FamilyName: familyDocument.Title,
            CategoryName: familyDocument.OwnerFamily?.FamilyCategory?.Name,
            VersionGuid: null,
            TypeNames: typeNames,
            AuthoredParameters: parameters,
            Issues: issues,
            IsPartial: issues.Any(issue => issue.Severity == RevitDataIssueSeverity.Error)
        );
    }

    public static AuthoredFamilySnapshot ExtractFromProjectFamily(Document projectDocument, Family family) {
        var issues = new List<RevitDataIssue>();
        IReadOnlyList<FamilyParameterSnapshot> parameters = [];
        IReadOnlyList<string> typeNames = [];
        var editDiagnostics = new List<(bool IsError, string Message)>();
        try {
            _ = projectDocument.ReadFamilyCopy(family, famDoc => {
                parameters = ExtractParameters(famDoc, issues, out typeNames);
                return true;
            }, editDiagnostics);
        } catch (Exception ex) {
            if (!editDiagnostics.Any(diagnostic => diagnostic.IsError))
                issues.Add(new RevitDataIssue(
                    family.IsEditable ? "FamilySnapshotExtractionFailed" : "FamilyNotEditable",
                    RevitDataIssueSeverity.Error,
                    ex is FamilyAlreadyOpenException ? ex.Message : $"Could not extract family document truth for '{family.Name}': {ex.Message}"
                ));
        } finally {
            issues.AddRange(editDiagnostics.Select(diagnostic => new RevitDataIssue(
                diagnostic.IsError ? "FamilyEditError" : "FamilyEditWarning",
                diagnostic.IsError ? RevitDataIssueSeverity.Error : RevitDataIssueSeverity.Warning,
                $"EditFamily for '{family.Name}': {diagnostic.Message}"
            )));
        }

        return new AuthoredFamilySnapshot(
            family.Id.Value(),
            family.UniqueId,
            family.Name,
            family.FamilyCategory?.Name,
            VersionGuid: null,
            typeNames,
            parameters,
            issues,
            IsPartial: issues.Any(issue => issue.Severity == RevitDataIssueSeverity.Error)
        );
    }

    private static IReadOnlyList<FamilyParameterSnapshot> ExtractParameters(
        FamilyDocument famDoc,
        List<RevitDataIssue> issues,
        out IReadOnlyList<string> typeNames
    ) {
        var fm = famDoc.FamilyManager;
        var types = fm.Types.Cast<FamilyType>().ToList();
        typeNames = types
            .Select(famDoc.Document.TypeName)
            .Distinct(StringComparer.Ordinal)
            .ToList();

        var snapshots = new List<FamilyParameterSnapshot>();
        foreach (var familyParameter in fm.GetParameters()) {
            try {
                snapshots.Add(ExtractParameter(famDoc, familyParameter, types, issues));
            } catch (Exception ex) {
                issues.Add(new RevitDataIssue(
                    "FamilyParameterSnapshotReadFailed",
                    RevitDataIssueSeverity.Error,
                    $"Could not read required fields for family parameter '{familyParameter.Definition?.Name}': {ex.GetType().FullName}: {ex.Message}",
                    ParameterName: familyParameter.Definition?.Name
                ));
            }
        }

        return snapshots
            .OrderBy(snapshot => snapshot.Definition.Identity.Name, StringComparer.OrdinalIgnoreCase)
            .ThenByDescending(snapshot => snapshot.Definition.IsInstance)
            .ToList();
    }

    private static FamilyParameterSnapshot ExtractParameter(
        FamilyDocument famDoc,
        FamilyParameter familyParameter,
        IReadOnlyList<FamilyType> types,
        List<RevitDataIssue> issues
    ) {
        var identity = ParameterIdentityFactory.FromFamilyParameter(familyParameter);
        var dataType = NormalizeForgeTypeId(familyParameter.Definition.GetDataType());
        var groupType = NormalizeForgeTypeId(familyParameter.Definition.GetGroupTypeId());
        var formula = string.IsNullOrWhiteSpace(familyParameter.Formula) ? null : familyParameter.Formula;

        var valuesPerType = new Dictionary<string, string?>(StringComparer.Ordinal);
        var spec = familyParameter.Definition.GetDataType();
        var format = familyParameter.StorageType == StorageType.Double ? ParameterPortableFormat.ForSpec(spec) : null;
        foreach (var type in types)
            valuesPerType[famDoc.Document.TypeName(type)] = format is not null && type.HasValue(familyParameter) && type.AsDouble(familyParameter) is { } value
                ? format(value) : famDoc.GetValueString(type, familyParameter);

        return new FamilyParameterSnapshot(
            new ParameterDefinitionDescriptor(
                identity,
                familyParameter.IsInstance,
                dataType,
                dataType == null ? null : RevitLabelCatalog.GetLabelForSpec(familyParameter.Definition.GetDataType()),
                groupType,
                groupType == null
                    ? null
                    : RevitLabelCatalog.GetLabelForPropertyGroup(familyParameter.Definition.GetGroupTypeId()),
                (familyParameter.Definition as InternalDefinition)?.Visible,
                familyParameter.UserModifiable,
                ReadDescription(famDoc.Document, familyParameter, issues)
            ),
            familyParameter.IsShared ? LoadedFamilyParameterKind.SharedParameter : LoadedFamilyParameterKind.FamilyParameter,
            LoadedFamilyParameterPresence.Family,
            familyParameter.StorageType.ToString(),
            formula == null ? FormulaState.None : FormulaState.Present,
            formula,
            valuesPerType
        );
    }

    private static string? NormalizeForgeTypeId(ForgeTypeId forgeTypeId) =>
        string.IsNullOrWhiteSpace(forgeTypeId?.TypeId) ? null : forgeTypeId.TypeId;

    private static string? ReadDescription(Document document, FamilyParameter parameter, List<RevitDataIssue> issues) {
        if (Autodesk.Revit.DB.ParameterUtils.IsBuiltInParameter(parameter.Id)) return null;
        try {
            var getSchema = typeof(Autodesk.Revit.DB.ParameterUtils).GetMethod(
                "GetParameterSchema",
                BindingFlags.Static | BindingFlags.NonPublic,
                null,
                [typeof(ElementId), typeof(Document)],
                null
            ) ?? throw new MissingMethodException(typeof(Autodesk.Revit.DB.ParameterUtils).FullName, "GetParameterSchema");
            var json = (string)getSchema.Invoke(null, [parameter.Id, document])!;
            return JObject.Parse(json)["constants"]?.OfType<JObject>()
                .SingleOrDefault(constant => constant.Value<string>("id") == "description")?
                .Value<string>("value");
        } catch (Exception ex) {
            var cause = ex is System.Reflection.TargetInvocationException { InnerException: { } inner } ? inner : ex;
            issues.Add(new RevitDataIssue(
                "FamilyParameterDescriptionReadFailed",
                RevitDataIssueSeverity.Warning,
                $"Could not read optional description for family parameter '{parameter.Definition.Name}' via ParameterUtils.GetParameterSchema: {cause.GetType().FullName}: {cause.Message}",
                ParameterName: parameter.Definition.Name
            ));
            return null;
        }
    }
}
