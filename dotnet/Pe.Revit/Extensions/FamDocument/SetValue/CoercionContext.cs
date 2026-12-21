namespace Pe.Revit.Extensions.FamDocument.SetValue;

public sealed class CoercionContext {
    private CoercionContext(FamilyDocument familyDocument,
        FamilyManager familyManager,
        FamilyParameter targetParam,
        object? sourceValue,
        StorageType sourceStorageType,
        string? sourceValueString = null,
        ForgeTypeId? sourceDataType = null,
        ForgeTypeId? targetUnitType = null,
        ForgeTypeId? sourceUnit = null) {
        this.FamilyDocument = familyDocument;
        this.FamilyManager = familyManager;
        this.TargetParam = targetParam;
        this.SourceValue = sourceValue;
        this.SourceStorageType = sourceStorageType;
        this.SourceValueString = sourceValueString;
        this.SourceDataType = sourceDataType;
        this.TargetUnitType = targetUnitType;
        this.SourceUnit = sourceUnit;
    }

    public ForgeTypeId? SourceUnit { get; }

    public FamilyDocument FamilyDocument { get; }

    public FamilyManager FamilyManager { get; }

    public FamilyParameter TargetParam { get; }

    public object? SourceValue { get; }

    public string? SourceValueString { get; }

    public ForgeTypeId? SourceDataType { get; }

    public StorageType SourceStorageType { get; }

    public StorageType TargetStorageType => this.TargetParam.StorageType;

    public ForgeTypeId TargetDataType => this.TargetParam.Definition.GetDataType();

    public ForgeTypeId? TargetUnitType { get; }

    public static CoercionContext FromValue(FamilyDocument doc, object? sourceValue, FamilyParameter targetParam) =>
        new(
            doc,
            doc.FamilyManager,
            targetParam,
            sourceValue,
            DeriveStorageTypeFromValue(sourceValue),
            targetUnitType: ComputeTargetUnitType(doc, targetParam));

    private static StorageType DeriveStorageTypeFromValue(object? value) =>
        value switch {
            double => StorageType.Double,
            int => StorageType.Integer,
            string => StorageType.String,
            ElementId => StorageType.ElementId,
            _ => StorageType.None
        };

    public static CoercionContext FromParam(FamilyDocument doc,
        FamilyParameter sourceParam,
        FamilyParameter targetParam,
        ForgeTypeId? sourceUnit = null) =>
        new(
            doc,
            doc.FamilyManager,
            targetParam,
            doc.GetValue(sourceParam),
            sourceParam.StorageType,
            doc.FamilyManager.CurrentType.AsValueString(sourceParam),
            sourceParam.Definition.GetDataType(),
            ComputeTargetUnitType(doc, targetParam),
            sourceUnit);

    private static ForgeTypeId? ComputeTargetUnitType(FamilyDocument doc, FamilyParameter targetParam) {
        try {
            return doc.GetUnits()
                .GetFormatOptions(targetParam.Definition.GetDataType())
                .GetUnitTypeId();
        } catch {
            return null;
        }
    }
}
