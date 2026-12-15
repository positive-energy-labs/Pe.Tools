using Newtonsoft.Json;
using Newtonsoft.Json.Converters;
using Newtonsoft.Json.Serialization;
using Pe.Revit.Space;
using Pe.Shared.RevitData.Space;
using Pe.Shared.HostContracts.Operations;
using Pe.Shared.Product;
using System.Security.Cryptography;
using System.Text;
using ProjectDocument = Pe.Revit.Operations.ProjectDocument;

namespace Pe.Revit.Global.Services.Host;

internal static class SpaceSceneOps {
    [Op("revit.detail.space-scene", OpSubject.Region, OpTouches.Geometry, Does = "Export native meshes, full 3D family frames and sized physical runs in host internal feet, including host insulation. Round and flat-oval profiles use 32 circumscribed facets. radialOverdrawFraction discloses the radius expansion, including float32 vertex rounding; round radial overdraw is below 0.484%. Physical diameterFt remains the outside diameter including insulation; bounds include the drawn expansion. Flex and curved runs retain native meshes. focusOnly captures host elementIds without context. Context is read per focus element: each element's own box (a run's location line and size) grown by contextPaddingFt, in every host and link placement, as one quick filter per source before any element loads; explicit bounds replace that reach. A region is admission: with elementIds, every focus element must lie inside it and keeps its own reach and the caller's focusOnly; with none, the region box is the bounds. Focus and context are planned together before capture, with cost in the stamp. Centre-line helpers, view-owned elements, CAD and link noise classes are excluded before iteration. Fitting/accessory insulation retains its own native mesh; only a represented duct/pipe run with matching thickness absorbs its insulation, classified after loading the host. Every source placement (loaded, unloaded or unavailable) reports what reach counted, kept, excluded by class and cut by a bound; detachedElementIds names focus members far from the rest. Context defaults to overview: runs and bounding boxes with no native geometry acquisition. Detailed representations must be selected explicitly and use at least 5 ft of context reach. The oriented option retains meshes for DirectShapes. The triangle-boxes option replaces context DirectShapes with envelopes fitted to their own triangles: frame candidates come from the 24 largest triangles, all vertices set extents, and frame=triangles discloses the approximation. The explicit detailed link-boxes choice uses each linked DirectShape's native source-document bounding box through the link transform, without geometry materialization; frame=link discloses its source frame and possible overdraw for internally rotated geometry. Metadata linkEnvelopes count boxes per link placement. looseElements is null with unmeasured-without-element-geometry: source bounds cannot identify the internally rotated tail cheaply. contextRepresentation meshes acquires native context in the same reach. none suppresses context. Primitive rows own zero vertices; representation distinguishes mesh, oriented-box and run. Oriented boxes carry center, three unit axes and half sizes. Symbol meshes are tessellated once per native geometry identity and detail during the operation, then placed through the instance and link transforms. Metadata phase distinguishes focus/context, unavailableElements identifies requested ids without meshes, omittedElements counts context excluded by the output budget, and completeness reports deferred context and acquisition resource limits. Successful artifacts preserve focus membership; unsupported parametric focus retains Medium/Fine meshes. Native triangle counts stop further acquisition after each tessellated face, so one already allocated face can exceed the acquisition budget. Completeness discloses omitted or deferred context. RPC returns bounded counts and the artifact id; full typed membership and source transforms remain in PSC1. No document mutation. Browser orbit, visibility and cuts need no further native calls.", Title = "Export Space Scene", ArtifactMetadata = typeof(SceneMetadata), Finds = ["space", "3d", "mesh", "viewer", "context", "section"], Cost = OpCost.Expensive, Example = "{ \"elementIds\": [123], \"focusOnly\": true, \"maxTriangles\": 1500000 }")]
    private static SceneArtifact Export(SceneRequest request, ProjectDocument document, CancellationToken cancellationToken) {
        // Scene.Write owns the region: admission for focus elements (each keeps its own context reach), the bounds only when no focus is named.
        if (request.Region is null && request.Bounds is null && request.ElementIds is not { Count: > 0 })
            throw new ArgumentException("Choose a region or explicit focus elements.");
        var root = ProductRuntimeLayout.Current.Cache.ResolveModuleCachePath("space-scenes");
        Directory.CreateDirectory(root);
        var vertexTemp = Path.Combine(root, Guid.NewGuid().ToString("N") + ".vertices");
        using var vertices = new FileStream(vertexTemp, FileMode.CreateNew, FileAccess.ReadWrite, FileShare.None,
            81920, FileOptions.DeleteOnClose);
        var metadata = Scene.Write(document.Value, request, vertices, cancellationToken);
        vertices.Position = 0;
        return Publish(metadata, vertices, root);
    }

    // A receipt has no release message. Reserve a minute for its consumer to fetch the file. If the
    // directory fills with fresh receipts, refuse a new id rather than hand out a dangling reference.
    internal const int MaxScenes = 128;
    internal const long MaxSceneBytes = 1024L * 1024 * 1024;

    internal static SceneArtifact Publish(SceneMetadata metadata, Stream vertices, string root) {
        Directory.CreateDirectory(root);
        var temp = Path.Combine(root, Guid.NewGuid().ToString("N") + ".tmp");
        try {
            var json = Encoding.UTF8.GetBytes(JsonConvert.SerializeObject(metadata, new JsonSerializerSettings {
                ContractResolver = new CamelCasePropertyNamesContractResolver(),
                Converters = [new StringEnumConverter()]
            }));
            // Keep the staging file exclusive until the directory lock is held. Cleanup can never
            // mistake an in-flight capture, serialization or hash pass for an abandoned write.
            using var output = new FileStream(temp, FileMode.CreateNew, FileAccess.ReadWrite, FileShare.None);
            using (var writer = new BinaryWriter(output, Encoding.UTF8, true)) {
                writer.Write(0x31435350); // PSC1, little endian.
                writer.Write(json.Length);
                writer.Write(json);
                while (output.Position % 4 != 0) writer.Write((byte)0);
                vertices.CopyTo(output);
            }
            var length = output.Length;
            output.Position = 0;
            var id = Hash(output);
            var path = Path.Combine(root, id + ".bin");
            var reference = new SceneArtifactReference(id, $"/pe/space/scenes/{id}/artifact", length);
            var artifact = new SceneArtifact(metadata.ToReceipt(), SceneEvidence.From(metadata.Evidence, reference));
            using var lease = LockDirectory(root);
            output.Dispose();
            Reserve(root, id, length, temp);
            if (File.Exists(path)) {
                bool verified;
                using (var existing = File.OpenRead(path)) verified = existing.Length == length && Hash(existing) == id;
                if (verified) File.Delete(temp);
                else File.Replace(temp, path, null);
            } else File.Move(temp, path);
            File.SetLastWriteTimeUtc(path, DateTime.UtcNow);
            return artifact;
        } finally {
            File.Delete(temp);
        }
    }

    private static string Hash(Stream stream) {
        using var sha = SHA256.Create();
        return BitConverter.ToString(sha.ComputeHash(stream)).Replace("-", "").ToLowerInvariant();
    }

    // Process death releases this handle. Keeping the empty lock file gives every publisher of this
    // directory (including other Revit years and processes) the same exclusion point.
    private static FileStream LockDirectory(string root) {
        var clock = Stopwatch.StartNew();
        var path = Path.Combine(root, ".publish.lock");
        while (true) {
            try { return new FileStream(path, FileMode.OpenOrCreate, FileAccess.ReadWrite, FileShare.None); }
            catch (IOException ex) when ((ex.HResult & 0xffff) is 32 or 33 && clock.Elapsed < TimeSpan.FromSeconds(30)) {
                System.Threading.Thread.Sleep(10);
            }
        }
    }

    private static void Reserve(string root, string id, long bytes, string temp) {
        var directory = new DirectoryInfo(root);
        foreach (var file in directory.EnumerateFiles()) {
            if (file.Extension is not (".tmp" or ".vertices") || file.Name == Path.GetFileName(temp)
                || !Guid.TryParseExact(Path.GetFileNameWithoutExtension(file.Name), "N", out _)) continue;
            try {
                using var orphan = new FileStream(file.FullName, FileMode.Open, FileAccess.Read, FileShare.None, 1, FileOptions.DeleteOnClose);
            } catch (IOException) { } // In use or already removed.
            catch (UnauthorizedAccessException) { } // Pending delete (live vertices).
        }
        var fresh = DateTime.UtcNow.AddMinutes(-1);
        if (bytes > MaxSceneBytes) throw new IOException("Scene exceeds the disk cache budget.");
        // The host route owns only lowercase SHA-256 names. Never evict unrelated binary files.
        var scenes = directory.EnumerateFiles("*.bin").Where(file => {
            var name = Path.GetFileNameWithoutExtension(file.Name);
            return file.Extension == ".bin" && name.Length == 64 && name != id
                && name.All(c => c is >= '0' and <= '9' or >= 'a' and <= 'f');
        }).OrderBy(f => f.LastWriteTimeUtc).ToList();
        var count = 1 + scenes.Count;
        bytes += scenes.Sum(f => f.Length);
        // Evict oldest first. A victim a reader holds without delete sharing keeps its space and slot. A reader that shares
        // delete loses the name at once but keeps the bytes until it closes: that bounded overshoot is counted as freed.
        foreach (var file in scenes.TakeWhile(f => f.LastWriteTimeUtc < fresh)) {
            if (count <= MaxScenes && bytes <= MaxSceneBytes) break;
            var length = file.Length; // FileInfo.Delete invalidates the cached length.
            try { file.Delete(); }
            catch (IOException ex) when ((ex.HResult & 0xffff) is 32 or 33) { continue; } // Open without delete sharing.
            catch (UnauthorizedAccessException) when (!File.Exists(file.FullName)) { } // Pending delete. Read-only and access denied surface.
            if (File.Exists(file.FullName)) continue;
            count--;
            bytes -= length;
        }
        if (count > MaxScenes || bytes > MaxSceneBytes)
            throw new IOException("Recent or in-use scene exports fill the disk cache. Retry in one minute.");
    }
}
