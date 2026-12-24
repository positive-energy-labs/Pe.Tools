using System.ComponentModel;
namespace Pe.Shared.RevitData;

[Description("What Project Information says about this model's project folder and decision set. State is 'unbound' (no stamp), 'rebind' (an older Pe.Tools stamped only the folder in Path; choose the folder again to give the model a decision set), 'bound', or 'moved-or-copy' (the model is open from a different place than the one stamped, and someone has to say which). Set is 32 lowercase hex and From is the set a copy started from. Username is the Revit sign-in that read it, an unverified claim.")]
public sealed record ProjectHomeGetData(string State, string? Path, string? Set, string? From, string Username);

[Description("The host-validated folder, relative to the shared root with forward slashes.")]
public sealed record ProjectHomeSetRequest(string Path);

[Description("The answer to moved-or-copy. 'moved' keeps this model's decision set and stamps where the model is now. 'copy' gives this model a new decision set that starts from the original's.")]
public sealed record ProjectHomeAnswerRequest(string Answer);
