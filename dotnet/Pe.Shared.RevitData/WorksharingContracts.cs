using System.ComponentModel;
namespace Pe.Shared.RevitData;

[Description(
    "What a model write will borrow on a workshared central. Present only on workshared documents. A commit borrows\n" +
    "every element it changes that the user does not already own, and they stay borrowed until the user syncs with\n" +
    "central or relinquishes; a write never syncs. Creates names model-wide definitions the write adds (new elements\n" +
    "the user owns until sync).\n            ")]
public sealed record WorksharingDisclosure(bool Cloud, IReadOnlyList<WorksharedElement> Elements, IReadOnlyList<string> Creates);

[Description("Status: borrows (free now; the commit borrows it), owned (already yours), blocked (Owner holds it; the write is refused by Revit).")]
public sealed record WorksharedElement(long Id, string Name, string Status, string? Owner);
