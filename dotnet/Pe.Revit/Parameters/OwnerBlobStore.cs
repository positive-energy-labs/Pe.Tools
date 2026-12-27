using Pe.Revit.Extensions.ProjDocument;
using Newtonsoft.Json.Linq;
using Pe.Shared.Product;
using Pe.Shared.RevitData.Serialization;
using Pe.Shared.StorageRuntime;
using Pe.Revit.Loader.Documents;

namespace Pe.Revit.Parameters;

public static class OwnerBlobStore {
    internal static readonly AsyncLocal<string?> RecoveryStateOverride = new();

    public static SharedDefinitionSpec Spec(OwnerDescriptor owner) =>
        new(owner.Name, SpecTypeId.String.Text, Description: owner.Description, Guid: owner.Guid, Visible: false, UserModifiable: false);

    public static OwnerBlobRead Read(Document document, OwnerDescriptor owner) =>
        OwnerBlob.Decode(owner, document.ProjectInformation?.get_Parameter(owner.Guid)?.AsString());

    public static OwnerBlobRead Read(Element element, OwnerDescriptor owner) =>
        OwnerBlob.Decode(owner, element.get_Parameter(owner.Guid)?.AsString());

    public static bool Write(Document document, OwnerDescriptor owner, JObject data) {
        HomeDoor.Require("owner-blob", owner.Guid);
        RequireWritable(document, document.ProjectInformation, owner);
        return Write(EnsureOnProjectInformation(document, owner), document, owner, data);
    }

    public static bool Write(Document document, OwnerDescriptor owner, JObject data, OwnerBlobReplacement replacing) {
        if (replacing is null) throw new ArgumentNullException(nameof(replacing));
        RequireWritable(document, document.ProjectInformation, owner);
        var parameter = document.ProjectInformation?.get_Parameter(owner.Guid)
            ?? throw new InvalidOperationException($"The stored '{owner.Name}' disappeared since replacement was planned.");
        return Write(parameter, document, owner, data, replacing);
    }

    public static bool WriteWithoutPreview(Document document, OwnerDescriptor owner, JObject data) =>
        Read(document, owner).Replacement is { } replacing
            ? Write(document, owner, data, replacing)
            : Write(document, owner, data);

    private static void RequireWritable(Document document, Element? element, OwnerDescriptor owner) {
        if (!document.IsModifiable)
            throw new InvalidOperationException($"'{owner.Name}' writes require an open Revit transaction.");
        if (element is null || !document.IsWorkshared || document.IsDetached) return;
        if (WorksharingUtils.GetCheckoutStatus(document, element.Id, out var holder) == CheckoutStatus.OwnedByOtherUser)
            throw new InvalidOperationException(
                $"{holder} holds '{element.Name}' ({element.UniqueId}), so '{owner.Name}' was not written. Ask {holder} to synchronize and relinquish it, then retry.");
    }

    public static bool Write(Element element, OwnerDescriptor owner, JObject data) {
        RequireWritable(element.Document, element, owner);
        return Write(RequireParameter(element, owner), element.Document, owner, data);
    }

    public static bool Write(Element element, OwnerDescriptor owner, JObject data, OwnerBlobReplacement replacing) {
        if (replacing is null) throw new ArgumentNullException(nameof(replacing));
        RequireWritable(element.Document, element, owner);
        return Write(RequireParameter(element, owner), element.Document, owner, data, replacing);
    }

    private static Parameter RequireParameter(Element element, OwnerDescriptor owner) =>
        element.get_Parameter(owner.Guid)
        ?? throw new InvalidOperationException($"'{owner.Name}' is not bound on element {element.Id}.");

    private static bool Write(Parameter parameter, Document document, OwnerDescriptor owner, JObject data,
        OwnerBlobReplacement? replacing = null) {
        using var write = HomeDoor.RecordWrite(owner.Guid);
        var raw = parameter.AsString();
        var stored = OwnerBlob.Decode(owner, raw);
        if (OwnerBlob.Replace(stored, data, (replacement, replacedRaw) => {
            if (parameter.IsReadOnly)
                throw new InvalidOperationException($"'{owner.Name}' is read-only.");
            StoredFile.KeepModelRecord(RecoveryStateOverride.Value ?? ProductRuntimeLayout.Current.State.RootPath,
                replacement.Owner, PeDocumentIdentity.KeyOf(document).Value, replacedRaw, replacement.Reason);
        }, replacing) is not { } text) return false;
        if (parameter.IsReadOnly)
            throw new InvalidOperationException($"'{owner.Name}' is read-only.");
        if (!string.Equals(parameter.AsString(), raw, StringComparison.Ordinal))
            throw new InvalidOperationException($"'{owner.Name}' changed before replacement.");
        if (!parameter.Set(text))
            throw new InvalidOperationException($"Revit rejected the '{owner.Name}' value.");
        if (!string.Equals(parameter.AsString(), text, StringComparison.Ordinal))
            throw new InvalidOperationException($"'{owner.Name}' did not read back exactly as written.");
        return true;
    }

    private static Parameter EnsureOnProjectInformation(Document document, OwnerDescriptor owner) {
        if (document.ProjectInformation?.get_Parameter(owner.Guid) is { } existing)
            return existing;
        _ = SharedParameterBinder.EnsureProjectBinding(document, Spec(owner), [BuiltInCategory.OST_ProjectInformation]);
        document.Regenerate();
        return document.ProjectInformation?.get_Parameter(owner.Guid)
               ?? throw new InvalidOperationException($"Bound '{owner.Name}' was not available on Project Information.");
    }
}
