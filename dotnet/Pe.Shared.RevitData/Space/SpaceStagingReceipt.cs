using System.ComponentModel;

namespace Pe.Shared.RevitData.Space;

[Description("One staged file: lowercase SHA-256 and exact byte length of what Revit wrote.")]
public sealed record SpaceStagedFile(string Sha256, long ByteLength);

[Description(
    "Operation-scoped private handoff: files live under <host state>/cache/space-staging/<Token>/\n" +
    "                (snapshot.json, chunks/<sha>.pesg, scene.psc1). The host verifies lengths and digests, ingests via\n" +
    "                SpaceObservations.publish, deletes the folder, strips this receipt and stamps the authority observation id.\n" +
    "                Snapshot is null (and Chunks empty) when no complete region was searched; a scene still stages its PSC1.")]
public sealed record SpaceStagingReceipt(string Token, SpaceStagedFile? Snapshot, IReadOnlyList<SpaceStagedFile> Chunks, SpaceStagedFile? Scene);
