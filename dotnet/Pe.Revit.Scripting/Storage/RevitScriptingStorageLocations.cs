using Pe.Shared.HostContracts.Scripting;
using Pe.Shared.Product;

namespace Pe.Revit.Scripting.Storage;

public static class RevitScriptingStorageLocations {
    public const string ProjectFileName = ScriptingWorkspaceLayout.ProjectFileName;
    public const string AgentsFileName = ScriptingWorkspaceLayout.AgentInstructionsFileName;
    public const string ReadmeFileName = ScriptingWorkspaceLayout.ReadmeFileName;
    public const string PodManifestFileName = ScriptingWorkspaceLayout.PodManifestFileName;
    public const string SourceDirectoryName = ScriptingWorkspaceLayout.SourceDirectoryName;
    public const string InlineTraceDirectoryName = "_inline";
    public const string SampleFileName = ScriptingWorkspaceLayout.SampleScriptFileName;

    public static string ResolveInlineTraceDirectory() =>
        Path.Combine(ProductRuntimeLayout.Current.State.RunsPath, InlineTraceDirectoryName);

    public static string ResolveNewPodFolder(string workspaceKey) =>
        ScriptingWorkspaceLocations.ResolveWorkspaceRoot(workspaceKey);
}
