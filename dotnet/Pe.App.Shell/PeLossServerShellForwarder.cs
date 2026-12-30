using Autodesk.Revit.DB.ExtensibleStorage;
using Autodesk.Revit.DB.ExternalService;
using Autodesk.Revit.DB.Mechanical;
using Pe.Shared.RevitData.Ducts;
using Serilog;
using System.Runtime.CompilerServices;

namespace Pe.App.Shell;

public sealed class PeLossServerShellForwarder : IDuctFittingAndAccessoryPressureDropServer {
    public static void Register() {
        var service = (MultiServerService)ExternalServiceRegistry.GetService(
            ExternalServices.BuiltInExternalServices.DuctFittingAndAccessoryPressureDropService);
        if (!service.IsRegisteredServerId(DuctLossResult.ServerId))
            service.AddServer(new PeLossServerShellForwarder());
        var active = service.GetActiveServerIds().ToList();
        if (!active.Contains(DuctLossResult.ServerId)) {
            active.Add(DuctLossResult.ServerId);
            service.SetActiveServers(active);
        }
        Log.Information("Pe loss server {Id} registered ({Active} active duct loss servers)", DuctLossResult.ServerId, active.Count);
    }

    public static Schema Schema() => Autodesk.Revit.DB.ExtensibleStorage.Schema.Lookup(DuctLossResult.Owner.Guid) ?? Build();

    private static Schema Build() {
        var b = new SchemaBuilder(DuctLossResult.Owner.Guid);
        b.SetSchemaName(DuctLossResult.Owner.Name);
        b.SetReadAccessLevel(AccessLevel.Public);
        b.SetWriteAccessLevel(AccessLevel.Public);
        b.SetDocumentation(DuctLossResult.Owner.Description);
        _ = b.AddSimpleField(DuctLossResult.ResultsField, typeof(string));
        return b.Finish();
    }

    public Guid GetServerId() => DuctLossResult.ServerId;
    public ExternalServiceId GetServiceId() => ExternalServices.BuiltInExternalServices.DuctFittingAndAccessoryPressureDropService;
    public string GetName() => "Pe duct loss";
    public string GetVendorId() => "PE";
    public string GetDescription() => "Consumes host-priced fitting coefficients; refuses changed or ambiguous velocity-pressure bases.";
    public Schema GetDataSchema() => Schema();
    public bool IsApplicable(DuctFittingAndAccessoryPressureDropData data) => true;

    [MethodImpl(MethodImplOptions.NoInlining)]
    public bool Calculate(DuctFittingAndAccessoryPressureDropData data) =>
        PeAppShell.LossServerSlot.TryInvoke(handler => handler(data), out var ok) && ok;
}
