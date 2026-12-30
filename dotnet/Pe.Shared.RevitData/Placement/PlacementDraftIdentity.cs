using System.ComponentModel;
namespace Pe.Shared.RevitData.Placement;

[Description(
    "The native identity of one Placement draft as it stands now: its solve generation and a digest of its content\n" +
    "(Content: the record's identity binding plus every member's live geometry).\n" +
    "A rehearsal of \"convert the current draft\" records the identity it converted; a build citing that rehearsal is\n" +
    "pinned to it (ExpectedGeneration, ExpectedDraftDigest).\n            ")]
public sealed record PlacementDraftIdentity(string Generation, string Digest);
