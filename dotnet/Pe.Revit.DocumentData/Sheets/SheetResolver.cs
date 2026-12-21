namespace Pe.Revit.DocumentData.Sheets;

public static class SheetResolver {
    public static ViewSheet? ByNumberOrName(Document document, string token) {
        var sheets = new FilteredElementCollector(document)
            .OfClass(typeof(ViewSheet))
            .Cast<ViewSheet>()
            .Where(sheet => !sheet.IsTemplate)
            .ToList();

        return sheets.FirstOrDefault(sheet => string.Equals(sheet.SheetNumber, token, StringComparison.OrdinalIgnoreCase))
               ?? sheets.FirstOrDefault(sheet => string.Equals(sheet.Name, token, StringComparison.OrdinalIgnoreCase));
    }
}
