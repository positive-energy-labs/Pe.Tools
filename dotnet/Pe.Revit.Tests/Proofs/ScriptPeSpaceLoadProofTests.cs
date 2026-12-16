using Newtonsoft.Json.Linq;
using Pe.Revit.Compat;
using Pe.Revit.Scripting.Execution;
using Pe.Shared.HostContracts.Scripting;
using System.IO;
using System.Runtime.CompilerServices;
#if REVIT2025_OR_GREATER
using System.Runtime.Loader;
#endif

namespace Pe.Revit.Tests;

/// <summary>
///     Native witness for <c>mk-j4-1</c>: executing a <c>Pe.Space</c>-referencing script BEFORE anything loads
///     <c>Pe.Revit.Space</c> or <c>Pe.Space</c> must bind <c>Pe.Space</c> in the host's non-collectible context
///     so subsequent native Space scene operations never fail with <c>FileLoadException (0x80131515)</c>.
/// </summary>
public sealed class ScriptPeSpaceLoadProofTests {
    [Test]
    public void Script_using_PeSpace_before_native_Space_scene_does_not_break_SpaceScene(UIApplication uiApplication) {
        Assert.That(IsAssemblyLoaded("Pe.Revit.Space"), Is.False,
            "Precondition: Pe.Revit.Space must not be loaded before the script executes (run solo in a fresh session).");
        Assert.That(IsAssemblyLoaded("Pe.Space"), Is.False,
            "Precondition: Pe.Space must not be loaded before the script executes (run solo in a fresh session).");

        var document = RevitFamilyFixtureHarness.CreateProjectDocument(uiApplication.Application);
        try {
            long boxId;
            using (var transaction = new Transaction(document, "Create script Pe.Space proof box")) {
                _ = transaction.Start();
                boxId = CreateBox(document, 0, 0, 0, 2).Id.Value();
                _ = transaction.Commit();
            }

            var scripting = RevitScriptExecutionService.CreateDefault(() => uiApplication);
            var scriptResult = scripting.Execute(
                document,
                new ExecuteRevitScriptRequest(
                    """
                    using Pe.Space;
                    using Pe.Shared.RevitData.Space;
                    var box = new Aabb(0, 0, 0, 2, 2, 2);
                    var inside = SpatialBounds.Contains(box, new Vec3(1, 1, 1));
                    var outside = SpatialBounds.Contains(box, new Vec3(5, 5, 5));
                    Result(new {
                        peSpaceAssembly = typeof(SpatialBounds).Assembly.GetName().Name,
                        peSpaceInside = inside,
                        peSpaceOutside = outside
                    });
                    """,
                    PermissionMode: ScriptPermissionMode.ReadOnly
                ),
                "proof-script-pe-space-first"
            );

            Assert.That(
                scriptResult.Status,
                Is.EqualTo(ScriptExecutionStatus.Succeeded),
                () => string.Join("; ", scriptResult.Diagnostics.Select(d => $"{d.Stage}: {d.Message}"))
            );
            Assert.That(scriptResult.Data, Is.Not.Null);
            var data = JObject.FromObject(scriptResult.Data!);
            Assert.That(data["peSpaceAssembly"]?.ToString(), Is.EqualTo("Pe.Space"));
            Assert.That(data["peSpaceInside"]?.ToObject<bool>(), Is.True);
            Assert.That(data["peSpaceOutside"]?.ToObject<bool>(), Is.False);

#if REVIT2025_OR_GREATER
            var peSpaceCopies = AppDomain.CurrentDomain.GetAssemblies()
                .Where(a => string.Equals(a.GetName().Name, "Pe.Space", StringComparison.OrdinalIgnoreCase))
                .ToList();
            Assert.That(peSpaceCopies, Is.Not.Empty, "Script execution must have loaded Pe.Space.");
            Assert.That(
                peSpaceCopies.Any(a => AssemblyLoadContext.GetLoadContext(a)?.IsCollectible == true),
                Is.False,
                "Pe.Space must never be loaded into a collectible ScriptLoadContext."
            );
            var hostContext = AssemblyLoadContext.GetLoadContext(typeof(ScriptAssemblyLoadService).Assembly);
            Assert.That(
                peSpaceCopies.All(a => ReferenceEquals(AssemblyLoadContext.GetLoadContext(a), hostContext)),
                Is.True,
                "Pe.Space must share the host's non-collectible load context with Pe.Revit.Scripting."
            );
#endif

            // Only now trigger JIT + bind of Pe.Revit.Space -> Pe.Space through the native Space scene path.
            var (elementCount, vertexBytes) = NativeSpaceSceneInvoker.WriteFocusScene(document, boxId);
            Assert.That(elementCount, Is.EqualTo(1));
            Assert.That(vertexBytes, Is.GreaterThan(0));
        } finally {
            _ = document.Close(false);
        }
    }

    private static bool IsAssemblyLoaded(string simpleName) =>
        AppDomain.CurrentDomain.GetAssemblies()
            .Any(a => string.Equals(a.GetName().Name, simpleName, StringComparison.OrdinalIgnoreCase));

    private static DirectShape CreateBox(Document document, double x, double y, double z, double size) {
        using var loop = new CurveLoop();
        var points = new[] {
            new XYZ(x, y, z),
            new XYZ(x + size, y, z),
            new XYZ(x + size, y + size, z),
            new XYZ(x, y + size, z)
        };
        for (var i = 0; i < points.Length; i++)
            loop.Append(Line.CreateBound(points[i], points[(i + 1) % points.Length]));
        using var solid = GeometryCreationUtilities.CreateExtrusionGeometry([loop], XYZ.BasisZ, size);
        var shape = DirectShape.CreateElement(document, BuiltInCategory.OST_GenericModel.ToElementId());
        shape.SetShape([solid]);
        return shape;
    }

    /// <summary>
    ///     Isolated in its own non-inlined type so JITting the test method never loads
    ///     <c>Pe.Revit.Space</c> or <c>Pe.Space</c> before the script runs.
    /// </summary>
    private static class NativeSpaceSceneInvoker {
        [MethodImpl(MethodImplOptions.NoInlining)]
        public static (int ElementCount, long VertexBytes) WriteFocusScene(Document document, long elementId) {
            using var vertices = new MemoryStream();
            var metadata = Pe.Revit.Space.Scene.Write(
                document,
                new Pe.Shared.RevitData.Space.SceneRequest(
                    [elementId],
                    FocusOnly: true,
                    ContextRepresentation: Pe.Shared.RevitData.Space.SceneContextRepresentation.Meshes
                ),
                vertices
            );
            return (metadata.Elements.Count, vertices.Length);
        }
    }
}
