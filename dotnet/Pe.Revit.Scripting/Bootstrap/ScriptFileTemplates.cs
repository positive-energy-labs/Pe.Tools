using Pe.Revit.Scripting.Storage;
using Pe.Shared.Product;

namespace Pe.Revit.Scripting.Bootstrap;

internal static class ScriptFileTemplates {
    public static readonly IReadOnlyList<string> DefaultUsings = [
        "System",
        "System.Collections.Generic",
        "System.Diagnostics",
        "System.IO",
        "System.Linq",
        "System.Text",
        "System.Text.RegularExpressions",
        "Autodesk.Revit.DB",
        "Autodesk.Revit.DB.Architecture",
        "Autodesk.Revit.DB.Electrical",
        "Autodesk.Revit.DB.Mechanical",
        "Autodesk.Revit.DB.Plumbing",
        "Autodesk.Revit.DB.Structure",
        "Autodesk.Revit.UI",
        "Newtonsoft.Json.Linq",
        "Pe.Revit",
        "PeSdk.Compat",
        "Pe.Revit.Operations",
        "Pe.Revit.Parameters",
        "Pe.Revit.Failures",
        "Pe.Revit.Json",
        "Pe.Revit.Extensions.ProjDocument",
        "Pe.Revit.Extensions.FamDocument",
        "Pe.Revit.Extensions.FamManager",
        "Pe.Revit.Extensions.FamParameter",
        "Pe.Revit.Extensions.Id",
        "Pe.Revit.FamilyFoundry",
        "Pe.Revit.Placement",
        "Pe.Revit.Partition",
        "Pe.Revit.Space",
        "Pe.Revit.Takeoff",
        "Pe.Revit.Rooms",
        "Pe.Revit.Ducts",
        "Pe.Revit.Mep",
        "Pe.Revit.DocumentData.Glance",
        "Pe.Revit.DocumentData.Schedules",
        "Pe.Revit.DocumentData.Parameters",
        "Pe.Revit.DocumentData.Families.Loaded",
        "Pe.Revit.DocumentData.Sheets",
        "Pe.Revit.DocumentData.Selection",
        "Pe.Revit.Scripting",
        "Pe.Revit.Scripting.Context",
        "Pe.Shared.RevitData",
        "Pe.Shared.RevitData.Schedules",
        "Pe.Space",
        "FamilyDocument = Pe.Revit.Operations.FamilyDocument",
        "Opening = Autodesk.Revit.DB.Opening",
        "Room = Autodesk.Revit.DB.Architecture.Room",
        "Trace = System.Diagnostics.Trace",
        "Formatting = Newtonsoft.Json.Formatting",
        "Group = Autodesk.Revit.DB.Group",
        "JsonConvert = Newtonsoft.Json.JsonConvert"
    ];

    public static string CreateProject() =>
        $$"""
        <Project Sdk="Microsoft.NET.Sdk">
          <Import Project="{{ProductPathing.MachinePropsImport}}" />

          <ItemGroup>
            <!-- Your own <Reference> and <PackageReference> items go here. -->
          </ItemGroup>
        </Project>

        """;

    private const string ScriptExecution = """
        Use `find` to look up C# library members and their examples. Read `doc` directly. For a first check, try `Result(new { count = selection.Count });`.
        - Choose a `run` mode. The default `read` rejects model edits. Use `preview` to roll back edits on a writable target, then `commit` to keep them. Preview a workshared model on a detached copy.
        - Use `Transact("Rename", () => view.Name = name);` for one edit. Use `using` for every native transaction or transaction group. Keep it local and check `ThrowIfCancelled()` in loops.
        - The outer transaction group protects only the target document. Writes to other documents and files can persist. Save, sync and close require `commit` with `allowIrreversible`, which skips the outer group.
        - Inspect `envelope`, `changes.kept`, `changes.otherDocuments`, failures and diagnostics. Verify uncertain changes before retrying. Results over 1 MiB return a `resultArtifact` with its path, byte count and SHA-256.
        """;

    public static string CreateAgentGuide() =>
        $$"""
        # Pe.Tools

        ## Scope

        Agent guidance for Pe.Tools pods. A pod lives in one of three content homes: yours, the project's, or the firm's. A home holds authored files only. Run output, logs, caches, credentials, and installed binaries are machine state and never sit in a home.

        ## What a pod is

        A pod is one folder under `{{ProductPathNames.PodsDirectoryName}}/<folder>/` holding `{{ProductPathNames.PodManifestFileName}}`, and any of:

        - C# scripts, `.cs` or `.csx`, at any path. `{{ScriptingWorkspaceLayout.SourceDirectoryName}}/` is the usual home; a script may also sit beside the Page that runs it. One that `{{ProductPathNames.PodManifestFileName}}` declares as an entrypoint can run by its Pod id and relative path.
        - `pages/<page>/index.html` - plain HTML that loads `/pages/pe.js`. The Page runs on the app origin. Use the shipped `pe.d.ts` for the Page API and capture the target document before preparing a model edit.
        - `skills/<name>/SKILL.md` - the guidance an agent gets about this pod.
        - `{{ProductPathNames.SettingsDirectoryName}}/` - JSON members and fragments.
        - `{{ProductPathNames.AssetsDirectoryName}}/` - files a member or a script reads.

        Every file in a pod is a **member**, addressed everywhere as `{ pod: <id>, path: <relative path> }`. Nothing made at run time is one: run output and the values a Page keeps are machine state. The `build-pod` skill under `.agents/skills/` is the full account of entrypoints, script input and Pages.

        ## Identity

        Three facts, and no others:

        - the folder name is an address, never identity. Rename it freely.
        - the manifest `id` is the lineage, unique across every home. `@<id>/<path>` resolves to the installed pod with that id; two installed pods sharing an id fail and name both folders.
        - each member's SHA-256 is derived from its bytes and is never stored.

        `version` is a human label. Nothing resolves against it.

        ## What a member is for

        `$schema` is the only thing that says what a JSON member is for. A filename suffix selects nothing. A member with no `$schema` is plain data, and no library validates it. A member whose `$schema` an engine applies is a **spec**.

        ## Composition

        `$include` and `$preset` compose one member at a time, at the moment it is used:

        - `@local/<path>` resolves inside the same pod.
        - `@<id>/<path>` resolves to the installed pod whose manifest `id` matches.

        There are no hash pins. Export vendors every foreign fragment into `{{ProductPathNames.SettingsDirectoryName}}/_vendor/<id>/<path>` and rewrites the reference to `@local/_vendor/...`, so an archive composes from its own bytes. Import writes one `imported.json` (archive sha256, locator, date) as provenance; nothing validates it and nothing gates on it.

        Preparation gates `{{ProductPathNames.PodManifestFileName}}` structure and entrypoint source only. Members validate one at a time, when used, so a bad member never hides its siblings.

        ## Entrypoints

        Declare scripts offline in `{{ProductPathNames.PodManifestFileName}}` with `sourcePath` and optional `name` and `description`. For execution, use `find` to identify the document and entrypoint. Pass the selected target and script to `run`.

        {{ScriptExecution}}

        The entrypoint `name` and `description` label it for the practitioner who runs it; write both. An entrypoint with no `name` shows its source path, and a pod whose `{{ProductPathNames.PodManifestFileName}}` fails validation contributes no entrypoints at all.

        ## Output and receipts

        Find run output in `state/Runs/<pod id>/<runId>/`. The run owns `input.json` and `receipt.json`. Check the receipt for attribution, outcome and output references. An interrupted run may lack a receipt.

        Keep output outside the Pod. Write reports with `Artifacts` so sharing a Pod shares only authored files.

        `state/Runs/{{ProductPathNames.PodlessRunsDirectoryName}}/` holds the runs of scripts that came from no pod, one folder per run. `state/Runs/{{RevitScriptingStorageLocations.InlineTraceDirectoryName}}/` holds the source of each inline snippet that ran.

        ## Where to work

        | To do this | Go here |
        | --- | --- |
        | browse pods, edit a member, read its runs | the `/pods` route |
        | capture, edit, and apply one family | the `/family` route |
        | the same across loaded families | the `/families` route |
        | capture and apply a schedule, push cell values | the `/schedules` route |
        | run an entrypoint from a terminal or a non-Pea agent | `pea run --help` for the current Pod and document options |
        | run an entrypoint from a Page | the Page SDK in `pe.js` and its `pe.d.ts` declarations |
        | follow a workflow Pea already knows | `find` the skill and open its card |

        `/pods` runs no entrypoint. It browses and edits members, runs and captures schedules, and hands a Family Foundry member to the `/families` route.

        ## What a script may reference

        A script compiles and runs against exactly three sources:

        - the framework assemblies already loaded in the Revit process - `System*`, `Microsoft*`, `mscorlib`, `netstandard`, `WindowsBase`, `PresentationCore`, `PresentationFramework`. These are automatic.
        - every `<Reference>` and `<PackageReference>` you add in the pod's `{{ScriptingWorkspaceLayout.ProjectFileName}}`, plus the references this machine supplies: the scripting runtime, its `Pe.Revit*` siblings, `Pe.Shared.HostContracts`, `Pe.Shared.Product`, `Pe.Shared.RevitData`, `Pe.Space`, `Newtonsoft.Json`, `RevitAPI`, and `RevitAPIUI`.
        - NuGet packages already present in the local package cache. A package that is not installed is a resolve error, not a download.

        Any other assembly Revit has loaded is reachable, but not automatically: add a `<Reference>` naming it, with a `<HintPath>` to its dll, in `{{ScriptingWorkspaceLayout.ProjectFileName}}`. To point at your own build of an assembly this machine already supplies, write `<Reference Update="Name">` with your `<HintPath>`; yours wins. At run time the resolver prefers the copy Revit already has loaded over the file on disk unless the disk build differs, so what the script compiles against and what it runs against are the same build.

        ## Bootstrap

        Bootstrap runs when Pe.Tools creates or refreshes a pod.

        In the pod it only seeds. Each of these is created when missing and never rewritten, so a pod reads the same on every machine:

        - `{{ProductPathNames.PodManifestFileName}}`, `{{ProductPathNames.AgentInstructionsFileName}}`, `{{ProductPathNames.ReadmeFileName}}`, and `{{ScriptingWorkspaceLayout.ProjectFileName}}`.
        - the `{{ScriptingWorkspaceLayout.SourceDirectoryName}}/`, `{{ProductPathNames.SettingsDirectoryName}}/`, and `{{ProductPathNames.AssetsDirectoryName}}/` folders.

        Outside every home it rewrites two machine files:

        - `{{ProductPathing.MachinePropsImport}}` - this machine's Revit and Pe assembly paths and build settings. Every pod's `{{ScriptingWorkspaceLayout.ProjectFileName}}` imports it, so `dotnet build` checks `src/**/*.cs` classes offline. Run statement bodies and scripts elsewhere in the Pod through their keys to verify them.
        - this file. Edits here do not survive.

        `{{ScriptingWorkspaceLayout.ProjectFileName}}` is yours: it holds the one import and the references you add. Delete it and nothing refuses the pod; the next bootstrap seeds it again.
        """;

    public static string CreatePodReadme() =>
        $$"""
        # Pe Revit Scripting

        Author scripts offline in `{{ScriptingWorkspaceLayout.SourceDirectoryName}}/`. Declare each runnable file in `{{ProductPathNames.PodManifestFileName}}` under `entrypoints`, for example `{ "sourcePath": "src/Audit.cs", "name": "Audit", "description": "List missing sizes" }`.
        Use `find` to locate the Pod and target document, then `run` the entrypoint. From a Pod Page, use the shipped Page SDK and capture the target document before preparing inputs.

        {{ScriptExecution}}

        See `{{ProductPathNames.AgentInstructionsFileName}}` for the C# API and offline build.
        """;

    public static string CreatePodAgents() =>
        $$"""
        # Pod

        The Pe.Tools agent guide covers homes, composition and output. In this Pod, `{{ProductPathNames.PodManifestFileName}}` declares the id and entrypoints, `{{ProductPathNames.SettingsDirectoryName}}/` holds JSON members and `{{ProductPathNames.AssetsDirectoryName}}/` holds resources.

        ## Authoring a script

        - Use one concrete `PeScriptContainer` with `public override void Execute()` per entrypoint, or supply its body as statements. Other `.cs` declarations compile alongside. A `.csx` runs only when selected. Inline probes have no Pod.
        - Use `doc` for the target. `uidoc` and `selection` reflect it only when active. Use `app` and `revitVersion` for session facts.
        - Read arguments with `Arg<T>("name")` or `Arg<T>("name", fallback)` and files with `PodFile("assets/Tag.rfa")`. Return JSON once with `Result(value)`. Use `WriteLine` for text, `Notify` for progress and `Artifacts.WriteJson/WriteCsv/WriteText` for files.
        - Add DLL and package references to `{{ScriptingWorkspaceLayout.ProjectFileName}}`. With machine references bootstrapped, `dotnet build` checks `src/**/*.cs` classes offline. Refresh bootstrap after changing Revit versions.

        {{ScriptExecution}}
        """;

    public static string CreatePodManifest(string workspaceKey) =>
        $$"""
        {
          "schemaVersion": 2,
          "id": "{{(ScriptingWorkspaceLayout.IsWorkspaceSlug(workspaceKey) ? workspaceKey : "pod-" + Guid.NewGuid().ToString("N"))}}",
          "name": "{{workspaceKey}}",
          "version": "0.1.0",
          "entrypoints": []
        }
        """;
}
