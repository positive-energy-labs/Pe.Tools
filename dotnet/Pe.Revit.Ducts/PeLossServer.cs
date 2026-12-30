using Autodesk.Revit.DB.ExternalService;
using Autodesk.Revit.DB.Mechanical;
using Pe.Shared.RevitData.Ducts;
using Serilog;

namespace Pe.Revit.Ducts;

public static class PeLossServer {
    public static bool IsRegistered =>
        ((MultiServerService)ExternalServiceRegistry.GetService(ExternalServices.BuiltInExternalServices.DuctFittingAndAccessoryPressureDropService)).IsRegisteredServerId(DuctLossResult.ServerId);

    public static bool Calculate(DuctFittingAndAccessoryPressureDropData data) {
        var entity = data.GetDuctFittingAndAccessoryData().GetEntity();
        if (!entity.IsValid()) return false;
        var results = DuctLossResult.Decode(entity.Get<string>(DuctLossResult.ResultsField));
        if (results is null) Log.Warning("Pe loss server: host results are not a version {Version} envelope; reapply losses from Pe", DuctLossResult.Owner.Version);
        if (results is not { Count: > 0 } || results.Any(r => !Valid(r))) return false;
        var items = data.GetPresureDropItems();
        var coefficients = new List<double>();
        // FOOTGUN: Elbows, transitions and both tap legs need independently verified velocity-pressure bases.
        foreach (var item in items) {
            var pv = UnitUtils.ConvertFromInternalUnits(item.VelocityPressure, UnitTypeId.InchesOfWater60DegreesFahrenheit);
            var matches = results.Where(r => Math.Abs(r.VelocityPressureInWg - pv) <= 1e-7 * Math.Max(1, Math.Abs(pv)))
                .Select(r => r.Coefficient).Distinct().ToList();
            if (matches.Count != 1) {
                Log.Warning("Pe loss server: changed or ambiguous velocity pressure {Pv}; reapply losses from Pe", pv);
                return false;
            }
            coefficients.Add(matches[0]);
        }
        for (var i = 0; i < items.Count; i++) items[i].Coefficient = coefficients[i];
        return items.Count > 0;
    }

    internal static bool Valid(DuctLossResult result) =>
        !double.IsNaN(result.Coefficient) && !double.IsInfinity(result.Coefficient) &&
        !double.IsNaN(result.VelocityPressureInWg) && !double.IsInfinity(result.VelocityPressureInWg) &&
        result.VelocityPressureInWg >= 0;
}
