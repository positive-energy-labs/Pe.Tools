namespace Pe.Revit.Extensions.FamDocument;

public readonly struct FamilyDocument {
    public FamilyDocument(Document document) {
        if (document is null) throw new ArgumentNullException("Document is null.", nameof(document));
        if (!document.IsFamilyDocument)
            throw new ArgumentException(@"Document is not a family document.", nameof(document));
        if (document.FamilyManager is null)
            throw new InvalidOperationException("Family document's FamilyManager is null.");

        this.Document = document;
    }

    public Document Document { get; }

    public static implicit operator Document(FamilyDocument familyDocument) => familyDocument.Document;

    public FamilyManager FamilyManager => this.Document.FamilyManager;
    public Family OwnerFamily => this.Document.OwnerFamily;
    public string PathName => this.Document.PathName;

    public void SaveAs(string filePath, SaveAsOptions options) => this.Document.SaveAs(filePath, options);

    public FamilyComplexity Complexity() => FamilyComplexity.Measure(this);

    public ParameterDependencyGraph DependencyGraph() => ParameterDependencyGraph.Capture(this);
    public bool Close(bool save) => this.Document.Close(save);
    public Family LoadFamily(Document doc, IFamilyLoadOptions options) => this.Document.LoadFamily(doc, options);
    public Units GetUnits() => this.Document.GetUnits();
}
