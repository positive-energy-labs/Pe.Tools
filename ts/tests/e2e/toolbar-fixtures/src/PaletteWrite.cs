public sealed class PaletteWrite : PeScriptContainer
{
    public override void Execute()
    {
        doc.ProjectInformation.Name = "Toolbar palette full witness";
        Result(new { name = doc.ProjectInformation.Name });
    }
}
