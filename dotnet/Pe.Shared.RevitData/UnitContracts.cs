using System.ComponentModel;
namespace Pe.Shared.RevitData;

[Description(
    "That a surface measures this value, and the unit it renders it in, read from the Reading's own\n" +
    "document (a schedule field's effective format options, else that document's units for the\n" +
    "spec). Every spelling is one the parameter unit door accepts, so a human surface can stage a\n" +
    "bare number with it. Null where nothing is measurable at all; TypeId null where it measures\n" +
    "but this document shows no unit — the surface asks for one instead of letting a push refuse a\n" +
    "bare number later. Refusal where Revit failed to answer, never read as not-measured. Evidence only: no write path fills a unit from it.\n            ")]
public record MeasuredDisplayUnit(
    string SpecTypeId,
    string? TypeId,
    string? Label,
    string? Symbol,
    string? Refusal = null
);

public record UnitValueResolveItem(string Spec, string Unit, string Text);
[Description(
    "Read-only: hand Revit the text a person typed into a measured cell and let Revit say what it means.\n" +
    "The document is the op's target; no transaction, nothing written. When Items is set, Revit resolves\n" +
    "each item independently in order into Results so one bad item never fails the batch.")]
public record UnitValueResolveRequest(
    string Spec,
    string Unit,
    string Text,
    IReadOnlyList<UnitValueResolveItem>? Items = null
);

public record UnitValueResolveResult(bool Ok, double? Value, string? Text, string? Refusal);
[Description(
    "What Revit made of the text. Value is converted into the requested display unit and Text is Revit's\n" +
    "own rendering of it in that unit WITHOUT the symbol, so the surface renders \"Text Unit\" and stages\n" +
    "{ Text, Unit } — one rendering rule, and nothing kept that Revit did not say. A refusal carries Revit's\n" +
    "reason and stages nothing. For batched requests (Items), Results holds one per-item answer in order.")]
public record UnitValueResolveData(
    bool Ok,
    double? Value,
    string? Text,
    string? Refusal,
    IReadOnlyList<UnitValueResolveResult>? Results = null
);
