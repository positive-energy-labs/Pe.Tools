using Autodesk.Revit.DB.ExtensibleStorage;
using Autodesk.Revit.DB.ExternalService;
using Autodesk.Revit.DB.Mechanical;
using Pe.Shared.RevitData.Ducts;
using Serilog;
using System.Runtime.CompilerServices;

namespace Pe.App.Shell;

public sealed class PeLossServerShellForwarder : IDuctFittingAndAccessoryPressureDropServer {
    public static readonly Guid Id = new("5e1f0c0e-7e10-4c0e-9e1f-0000c0ef0001");
    private static readonly Guid SchemaId = DuctLossResult.Owner.Guid;
    public const string ResultsField = "Results";

    public static void Register() {
        var service = (MultiServerService)ExternalServiceRegistry.GetService(
            ExternalServices.BuiltInExternalServices.DuctFittingAndAccessoryPressureDropService);
        if (!service.IsRegisteredServerId(Id))
            service.AddServer(new PeLossServerShellForwarder());
        var active = service.GetActiveServerIds().ToList();
        if (!active.Contains(Id)) {
            active.Add(Id);
            service.SetActiveServers(active);
        }
        Log.Information("Pe loss server {Id} registered ({Active} active duct loss servers)", Id, active.Count);
    }

    public static bool IsRegistered =>
        ((MultiServerService)ExternalServiceRegistry.GetService(
            ExternalServices.BuiltInExternalServices.DuctFittingAndAccessoryPressureDropService))
        .IsRegisteredServerId(Id);

    public static Schema Schema() => Autodesk.Revit.DB.ExtensibleStorage.Schema.Lookup(SchemaId) ?? Build();

    private static Schema Build() {
        var b = new SchemaBuilder(SchemaId);
        b.SetSchemaName(DuctLossResult.Owner.Name);
        b.SetReadAccessLevel(AccessLevel.Public);
        b.SetWriteAccessLevel(AccessLevel.Public);
        b.SetDocumentation(DuctLossResult.Owner.Description);
        _ = b.AddSimpleField(ResultsField, typeof(string));
        return b.Finish();
    }

    public Guid GetServerId() => Id;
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
