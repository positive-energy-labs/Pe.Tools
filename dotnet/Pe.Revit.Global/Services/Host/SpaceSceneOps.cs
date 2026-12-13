using Newtonsoft.Json;
using Newtonsoft.Json.Converters;
using Newtonsoft.Json.Serialization;
using Pe.Revit.Space;
using Pe.Shared.RevitData.Space;
using Pe.Shared.HostContracts.Operations;
using Pe.Shared.Product;
using System.Buffers;
using System.Security.Cryptography;
using System.Text;
using ProjectDocument = Pe.Revit.Operations.ProjectDocument;

namespace Pe.Revit.Global.Services.Host;

internal static class SpaceSceneOps {
    internal const long DefaultCacheMaxBytes = 3L * (512L << 20); // 1.5 GiB
    private const int IoBufferBytes = 128 * 1024;
    private static readonly DateTime CanonicalObservedAt = new(1970, 1, 1, 0, 0, 0, DateTimeKind.Utc);
    private static readonly byte[] ZeroPad = [0, 0, 0];
    private static readonly JsonSerializerSettings SerializerSettings = new() {
        ContractResolver = new CamelCasePropertyNamesContractResolver(),
        Converters = [new StringEnumConverter()]
    };
    private static int _pruneRunning;

    [Op("revit.detail.space-scene", OpSubject.Region, OpTouches.Geometry, Does = "Export native meshes, full 3D family frames and sized physical runs in host internal feet, including host insulation. Round and flat-oval profiles use 32 circumscribed facets. radialOverdrawFraction discloses the radius expansion, including float32 vertex rounding; round radial overdraw is below 0.484%. Physical diameterFt remains the outside diameter including insulation; bounds include the drawn expansion. Flex and curved runs retain native meshes. focusOnly captures host elementIds without context. Context is read per focus element: each element's own box (a run's location line and size) grown by contextPaddingFt, in every host and link placement, as one quick filter per source before any element loads; explicit bounds replace that reach. A region is admission: with elementIds, every focus element must lie inside it and keeps its own reach and the caller's focusOnly; with none, the region box is the bounds. Focus and context are planned together before capture, with cost in the stamp. Centre-line helpers, view-owned elements, CAD and link noise classes are excluded before iteration. Fitting/accessory insulation retains its own native mesh; only a represented duct/pipe run with matching thickness absorbs its insulation, classified after loading the host. Every source placement (loaded, unloaded or unavailable) reports what reach counted, kept, excluded by class and cut by a bound; detachedElementIds names focus members far from the rest. Context defaults to overview: runs and bounding boxes with no native geometry acquisition. Detailed representations must be selected explicitly and use at least 5 ft of context reach. The oriented option retains meshes for DirectShapes. The triangle-boxes option replaces context DirectShapes with envelopes fitted to their own triangles: frame candidates come from the 24 largest triangles, all vertices set extents, and frame=triangles discloses the approximation. The explicit detailed link-boxes choice uses each linked DirectShape's native source-document bounding box through the link transform, without geometry materialization; frame=link discloses its source frame and possible overdraw for internally rotated geometry. Metadata linkEnvelopes count boxes per link placement. looseElements is null with unmeasured-without-element-geometry: source bounds cannot identify the internally rotated tail cheaply. contextRepresentation meshes acquires native context in the same reach. none suppresses context. Primitive rows own zero vertices; representation distinguishes mesh, oriented-box and run. Oriented boxes carry center, three unit axes and half sizes. Symbol meshes are tessellated once per native geometry identity and detail during the operation, then placed through the instance and link transforms. Metadata phase distinguishes focus/context, unavailableElements identifies requested ids without meshes, omittedElements counts context excluded by the output budget, and completeness reports deferred context and acquisition resource limits. Successful artifacts preserve focus membership; unsupported parametric focus retains Medium/Fine meshes. Native triangle counts stop further acquisition after each tessellated face, so one already allocated face can exceed the acquisition budget. Completeness discloses omitted or deferred context. RPC returns bounded counts and the artifact id; full typed membership and source transforms remain in PSC1. No document mutation. Browser orbit, visibility and cuts need no further native calls.", Title = "Export Space Scene", ArtifactMetadata = typeof(SceneMetadata), Finds = ["space", "3d", "mesh", "viewer", "context", "section"], Cost = OpCost.Expensive, Example = "{ \"elementIds\": [123], \"focusOnly\": true, \"maxTriangles\": 1500000 }")]
    private static SceneArtifact Export(SceneRequest request, ProjectDocument document, CancellationToken cancellationToken) {
        // Scene.Write owns the region: admission for focus elements (each keeps its own context reach), the bounds only when no focus is named.
        if (request.Region is null && request.Bounds is null && request.ElementIds is not { Count: > 0 })
            throw new ArgumentException("Choose a region or explicit focus elements.");
        var root = ProductRuntimeLayout.Current.Cache.ResolveModuleCachePath("space-scenes");
        Directory.CreateDirectory(root);
        var vertexTemp = Path.Combine(root, Guid.NewGuid().ToString("N") + ".vertices");
        try {
            SceneMetadata metadata;
            using (var vertices = new FileStream(vertexTemp, FileMode.CreateNew, FileAccess.Write, FileShare.None, IoBufferBytes))
                metadata = Scene.Write(document.Value, request, vertices, cancellationToken);
            using var input = new FileStream(vertexTemp, FileMode.Open, FileAccess.Read, FileShare.Read, IoBufferBytes, FileOptions.SequentialScan);
            return Publish(metadata, input, root);
        } finally {
            try { if (File.Exists(vertexTemp)) File.Delete(vertexTemp); } catch { }
        }
    }

    /// <summary>
    ///     Normalizes non-deterministic observation telemetry (wall-clock timestamps, CPU timings,
    ///     memory samples, and cold/warm cache counters) out of the serialized PSC1 artifact so identical
    ///     scenes hash to one SHA-256 file on disk while keeping full live telemetry on the returned receipt.
    /// </summary>
    internal static SceneMetadata CanonicalizeForArtifact(SceneMetadata metadata) => metadata with {
        Evidence = metadata.Evidence with { ObservedAt = CanonicalObservedAt, GeometryCost = null },
        RequestedElementIds = metadata.RequestedElementIds.OrderBy(id => id).ToArray(),
        DetachedElementIds = metadata.DetachedElementIds.OrderBy(id => id).ToArray(),
        Sources = metadata.Sources.Select(source => source.Read is null ? source : source with {
            Read = source.Read with {
                Excluded = SortDictionary(source.Read.Excluded),
                Milliseconds = 0,
                QueryMilliseconds = 0,
                ExcludeMilliseconds = 0,
                IterateMilliseconds = 0,
            }
        }).ToArray(),
        Work = new SceneWork(0, 0, 0, 0),
        Levels = metadata.Levels with { Work = new SceneLevelWork(0, 0, 0) },
    };

    private static IReadOnlyDictionary<string, int> SortDictionary(IReadOnlyDictionary<string, int> source) {
        var sorted = new SortedDictionary<string, int>(StringComparer.Ordinal);
        foreach (var pair in source) sorted[pair.Key] = pair.Value;
        return sorted;
    }

    internal static SceneArtifact Publish(SceneMetadata metadata, Stream vertices, string root) {
        Directory.CreateDirectory(root);
        var temp = Path.Combine(root, Guid.NewGuid().ToString("N") + ".tmp");
        try {
            var canonical = CanonicalizeForArtifact(metadata);
            var json = Encoding.UTF8.GetBytes(JsonConvert.SerializeObject(canonical, SerializerSettings));
            var pad = (4 - ((8 + json.Length) % 4)) % 4;
            var header = new byte[8];
            WriteInt32Le(header, 0, 0x31435350); // PSC1, little endian.
            WriteInt32Le(header, 4, json.Length);

            long totalBytes;
            string id;
            using (var hash = IncrementalHash.CreateHash(HashAlgorithmName.SHA256)) {
                using (var output = new FileStream(temp, FileMode.CreateNew, FileAccess.Write, FileShare.None, IoBufferBytes)) {
                    output.Write(header, 0, header.Length);
                    hash.AppendData(header, 0, header.Length);

                    output.Write(json, 0, json.Length);
                    hash.AppendData(json, 0, json.Length);

                    if (pad > 0) {
                        output.Write(ZeroPad, 0, pad);
                        hash.AppendData(ZeroPad, 0, pad);
                    }

                    var buffer = ArrayPool<byte>.Shared.Rent(IoBufferBytes);
                    try {
                        int read;
                        while ((read = vertices.Read(buffer, 0, buffer.Length)) > 0) {
                            output.Write(buffer, 0, read);
                            hash.AppendData(buffer, 0, read);
                        }
                    } finally {
                        ArrayPool<byte>.Shared.Return(buffer);
                    }

                    output.Flush(flushToDisk: true);
                    totalBytes = output.Length;
                }
                id = BitConverter.ToString(hash.GetHashAndReset()).Replace("-", "").ToLowerInvariant();
            }

            var path = Path.Combine(root, id + ".bin");
            if (!File.Exists(path)) {
                try {
                    File.Move(temp, path);
                } catch (IOException) when (File.Exists(path)) {
                    // Concurrent publish of the exact same content won the atomic rename.
                }
            }

            SchedulePrune(root, path);
            var reference = new SceneArtifactReference(id, $"/pe/space/scenes/{id}/artifact", totalBytes);
            return new SceneArtifact(metadata.ToReceipt(), SceneEvidence.From(metadata.Evidence, reference));
        } finally {
            try { if (File.Exists(temp)) File.Delete(temp); } catch { }
        }
    }

    private static void WriteInt32Le(byte[] dst, int offset, int value) {
        dst[offset] = (byte)value;
        dst[offset + 1] = (byte)(value >> 8);
        dst[offset + 2] = (byte)(value >> 16);
        dst[offset + 3] = (byte)(value >> 24);
    }

    private static void SchedulePrune(string root, string keepPath) {
        if (Interlocked.CompareExchange(ref _pruneRunning, 1, 0) != 0) return;
        _ = Task.Run(() => {
            try { PruneCache(root, DefaultCacheMaxBytes, keepPath); }
            finally { Interlocked.Exchange(ref _pruneRunning, 0); }
        });
    }

    /// <summary>Evicts oldest <c>.bin</c> files once <paramref name="root" /> exceeds <paramref name="maxBytes" />, and cleans stale temp debris.</summary>
    internal static int PruneCache(string root, long maxBytes = DefaultCacheMaxBytes, string? keepPath = null) {
        try {
            if (!Directory.Exists(root)) return 0;
            var dir = new DirectoryInfo(root);
            var tempCutoff = DateTime.UtcNow.AddHours(-1);
            var bins = new List<FileInfo>();
            long totalBytes = 0;

            foreach (var file in dir.EnumerateFiles()) {
                if (file.Extension.Equals(".bin", StringComparison.OrdinalIgnoreCase)) {
                    bins.Add(file);
                    totalBytes += file.Length;
                } else if (file.Extension.Equals(".tmp", StringComparison.OrdinalIgnoreCase)
                           || file.Extension.Equals(".vertices", StringComparison.OrdinalIgnoreCase)) {
                    if (file.LastWriteTimeUtc < tempCutoff) {
                        try { file.Delete(); } catch { }
                    }
                }
            }

            if (totalBytes <= maxBytes) return 0;
            bins.Sort(static (a, b) => {
                var cmp = a.LastWriteTimeUtc.CompareTo(b.LastWriteTimeUtc);
                return cmp != 0 ? cmp : StringComparer.OrdinalIgnoreCase.Compare(a.Name, b.Name);
            });

            var removed = 0;
            foreach (var file in bins) {
                if (totalBytes <= maxBytes) break;
                if (keepPath is not null && string.Equals(file.FullName, keepPath, StringComparison.OrdinalIgnoreCase)) continue;
                try {
                    var size = file.Length;
                    file.Delete();
                    totalBytes -= size;
                    removed++;
                } catch {
                    // Ignore locked or concurrently deleted files.
                }
            }
            return removed;
        } catch {
            return 0;
        }
    }
}
