using System.ComponentModel;
namespace Pe.Shared.RevitData.Placement;

[Description(
    "The native identity of one Placement draft as it stands now: its solve generation and a digest of its content\n" +
    "The digest binds the recorded targets and live member geometry.")]
public sealed record PlacementDraftIdentity(string Generation, string Digest);
