public sealed class Witness : PeScriptContainer
{
    public override void Execute() => Result(new { witness = "toolbar-script-result", model = doc.Title });
}
