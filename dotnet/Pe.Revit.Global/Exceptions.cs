namespace Pe.Revit.Global;

public class ElementIntersectException : Exception {
    public ElementIntersectException(ElementId? reference, ElementId[] intersections)
        : base(FormatDefaultMessage(reference, intersections)) {
        this.ReferenceElement = reference;
        this.IntersectionElements = intersections;
    }

    public ElementId? ReferenceElement { get; }
    public ElementId[] IntersectionElements { get; }

    private static string FormatDefaultMessage(ElementId? reference, ElementId[] intersections) {
        if (reference == null)
            return $"{intersections.Length} elements intersect";
        return $"Element {reference} has {intersections.Length} intersection{(intersections.Length != 1 ? "s" : "")}";
    }
}

