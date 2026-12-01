using Pe.Revit.Parameters;
using Pe.Shared.RevitData.Serialization;

public sealed class ProjectHome : PeScriptContainer
{
    public override void Execute()
    {
        var value = ProjectHomePointer.Read(OwnerBlobStore.Read(doc, ProjectHomePointer.Owner));
        if (value.Refusal is { } refusal)
            throw new System.InvalidOperationException(refusal);

        Result(new { path = value.Value?.Path });
    }
}
