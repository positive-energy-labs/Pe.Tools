using Autodesk.Revit.DB.Mechanical;
using Pe.Revit.Global.Ui;
using Serilog.Events;

namespace Pe.Revit.Global.Lib.Mep.Mechanical;

public class Ducts {
    public static Result<FamilyInstance> MakeTakeoffWithBranch(
        Document doc,
        MEPCurve trunkDuct,
        XYZ location,
        XYZ direction,
        double tapSizeFeet,
        DuctType ductType,
        Ballogger? balloon = null
    ) {
        try {
            var (level, _) = MepCurve.GetReferenceLevel(trunkDuct);
            if (level is null) return new InvalidOperationException("ReferenceLevel is null, nothing was found");

            var (systemType, _) = MepCurve.GetSystemType(trunkDuct);
            if (systemType is null) return new InvalidOperationException("SystemType is null, nothing was found");

            var boundingBox = new BoundingBoxXYZ();
            boundingBox.Min = location - new XYZ(tapSizeFeet / 2, tapSizeFeet / 2, tapSizeFeet / 2);
            boundingBox.Max = location + new XYZ(tapSizeFeet / 2, tapSizeFeet / 2, tapSizeFeet / 2);

            var outline = new Outline(boundingBox.Min, boundingBox.Max);
            var bbIntersectsFilter = new BoundingBoxIntersectsFilter(outline);

            var existingElements = new FilteredElementCollector(doc)
                .OfCategory(BuiltInCategory.OST_DuctFitting)
                .WhereElementIsNotElementType()
                .WherePasses(bbIntersectsFilter)
                .ToElements()
                .Where(e => e.Id != trunkDuct.Id)
                .ToList();

            if (existingElements.Any()) {
                var existingIds = existingElements.Select(e => e.Id).ToArray();
                return new ElementIntersectException(null, existingIds);
            }

            var branchStart = location;
            var branchEnd = location + (direction.Normalize() * 0.5);
            var branchDuct = Duct.Create(
                doc,
                systemType.Id,
                ductType.Id,
                level.Id,
                branchStart,
                branchEnd
            );
            if (branchDuct is null) return new InvalidOperationException("Branch duct is null, creation was faulty");
            _ = balloon?.AddDebug(LogEventLevel.Information, new StackFrame(),
                $"Created branch duct on {level.Name} with DuctType: {ductType.Name}, SystemType: {systemType.Name}");

            var diamParam = branchDuct.FindParameter(BuiltInParameter.RBS_CURVE_DIAMETER_PARAM);
            if (diamParam == null)
                return new InvalidOperationException("Branch duct diameter parameter not found");

            var setDiamSuccess = diamParam.Set(tapSizeFeet);
            if (!setDiamSuccess)
                _ = balloon?.Add(LogEventLevel.Warning, new StackFrame(), "Branch duct's diameter could not be set");

            var (branchConns, _) = Connectors.GetClosestToPoint(branchDuct, location);
            if (branchConns is null)
                return new InvalidOperationException("Branch connectors are null, nothing was found");
            var branchConn = branchConns[0];

            var fitting = doc.Create.NewTakeoffFitting(branchConn, trunkDuct);
            if (fitting is null) return new InvalidOperationException("Failed to create takeoff fitting");

            return !branchConn.IsConnected
                ? new InvalidOperationException("Tap not properly connected to branch duct.")
                : fitting;
        } catch (Exception ex) {
            return ex;
        }
    }
}