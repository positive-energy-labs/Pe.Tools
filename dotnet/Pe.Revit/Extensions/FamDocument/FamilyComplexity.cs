namespace Pe.Revit.Extensions.FamDocument;

public sealed record FamilyComplexity(int SketchPlanes, int Elements, int Types) {
    // TODO: 2026-12-21 Refit the wall-time proxy when FamilyWallTimeProxyProbe covers a second category and plan.
    public double PredictedSeconds =>
        Math.Exp(0.9276 * Math.Log(1 + this.SketchPlanes) + 1.4362 * Math.Log(1 + this.Elements) + 0.5204 * Math.Log(1 + this.Types) - 5.4443) / 1000;

    public override string ToString() =>
        $"sketchPlanes={this.SketchPlanes} elements={this.Elements} types={this.Types} predictedSeconds={this.PredictedSeconds:F1}";

    public static FamilyComplexity Measure(FamilyDocument document) {
        var elements = new FilteredElementCollector(document.Document).WhereElementIsNotElementType().ToElements();
        return new FamilyComplexity(elements.Count(element => element is SketchPlane), elements.Count, document.FamilyManager.Types.Size);
    }
}
