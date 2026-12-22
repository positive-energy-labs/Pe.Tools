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
        "Pe.Revit.Scripting",
        "Pe.Revit.Scripting.Context",
        "Pe.Shared.RevitData",
        "Pe.Shared.RevitData.Schedules",
        "Pe.Space"
    ];

    /// <summary>
    ///     The authored project a pod keeps (homes freeze shape 8). It carries one import, spelled the same on
    ///     every machine, and whatever references a person adds. Bootstrap never rewrites it.
    /// </summary>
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
        Read `doc` directly, including on read-only documents. Scripts run synchronously inside Revit and own their transactions.
        - Use `Transact("Rename", () => view.Name = name);` for one edit. Group edits into one undo entry with `TransactGroup("Update", () => { Transact("Rename", rename); Transact("Tag", tag); });` where `rename` and `tag` are actions. An exception escaping the group rolls its work back. Earlier commits outside it can survive failure, Stop or timeout.
        - Stop and timeout are cooperative. Call `ThrowIfCancelled()` in loops and pass `ct` to cancellable APIs. Close every native transaction you open.
        - Runs are real by default. Preview with `pe.script(key, { expectedDocument, rollback: true })` or add `--rollback` to `pea script execute`. Only the target document's transaction group rolls back. Writes to other documents and files can persist.
        - Inspect `changes.summary`, `changes.kept`, `changes.otherDocuments`, `failures` and diagnostics even on failure. Missing or null retention is unknown. Read back before claiming a change or retrying.
        """;

    /// <summary>The agent guide. It lives in the agent's working directory, never in a home, and is rewritten.</summary>
    public static string CreateAgentGuide() =>
        $$"""
        # Pe.Tools

        ## Scope

        Agent guidance for Pe.Tools pods. A pod lives in one of three content homes: yours, the project's, or the firm's. A home holds authored files only. Run output, logs, caches, credentials, and installed binaries are machine state and never sit in a home.

        ## What a pod is

        A pod is one folder under `{{ProductPathNames.PodsDirectoryName}}/<folder>/` holding `{{ProductPathNames.PodManifestFileName}}`, and any of:

        - C# scripts, `.cs` or `.csx`, at any path. `{{ScriptingWorkspaceLayout.SourceDirectoryName}}/` is the usual home; a script may also sit beside the Page that runs it. One that `{{ProductPathNames.PodManifestFileName}}` declares as an entrypoint runs by the key `script:@<id>/<path>`.
        - `pages/<page>/index.html` - plain HTML that loads `/pages/pe.js`. The Page runs on the app origin. Read its document key from `pe.doc` and capture the opening with `await pe.documentAct()` before preparing a model edit.
        - `skills/<name>/SKILL.md` - the guidance an agent gets about this pod.
        - `{{ProductPathNames.SettingsDirectoryName}}/` - JSON members and fragments.
        - `{{ProductPathNames.AssetsDirectoryName}}/` - files a member or a script reads.

        Every file in a pod is a **member**, addressed everywhere as `{ pod: <id>, path: <relative path> }`. Nothing made at run time is one: run output and a Page's event log are machine state. The `build-pod` skill under `.agents/skills/` is the full account of entrypoints, script input and Pages.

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

        Declare scripts offline in `{{ProductPathNames.PodManifestFileName}}` with `sourcePath` and optional `name` and `description`. For execution, use `pe_find` to identify the document and run the script key with `pe_do`, even for a census.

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
        | run an entrypoint from a terminal or a non-Pea agent | `pea script execute --workspace <folder> --source-path src/YourScript.cs --document-key <key>` |
        | run an entrypoint from a Page | `pe.script(key, { expectedDocument })` |
        | follow a workflow Pea already knows | `.agents/skills/` beside this file |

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
        Run `script:@<id>/src/Audit.cs` with `pe_do` and the document key, or call `await pe.script("src/Audit.cs", { expectedDocument })` from this Pod's Page. Capture `expectedDocument` with `await pe.documentAct()` before preparing inputs.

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
