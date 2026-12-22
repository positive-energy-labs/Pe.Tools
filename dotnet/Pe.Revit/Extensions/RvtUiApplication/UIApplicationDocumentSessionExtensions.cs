using Autodesk.Revit.UI;

namespace Pe.Revit.Extensions.ProjDocument;

public static class UIApplicationDocumentSessionExtensions {
    // FOOTGUN: Since Revit 2019, Process.MainWindowHandle can select the wrong parent for modal dialogs. Use UIApplication.MainWindowHandle.
    public static IntPtr GetActiveWindowHandle(this UIApplication uiApp) =>
        uiApp?.MainWindowHandle ?? IntPtr.Zero;

    public static UIDocument? GetActiveUIDocument(this UIApplication uiApp) =>
        uiApp?.ActiveUIDocument;

    public static Document? GetActiveDocument(this UIApplication uiApp) =>
        uiApp.GetActiveUIDocument()?.Document;

    public static View? GetActiveView(this UIApplication uiApp) =>
        uiApp.GetActiveUIDocument()?.ActiveView;

    public static IEnumerable<Document> GetOpenDocuments(this UIApplication uiApp) =>
        uiApp?.Application.Documents.Cast<Document>() ?? [];

    public static Document? FindOpenDocumentByPath(this UIApplication uiApp, string documentPath) {
        if (uiApp == null || string.IsNullOrWhiteSpace(documentPath))
            return null;

        return uiApp.GetOpenDocuments().FirstOrDefault(doc =>
            string.Equals(doc.GetDocumentPath(), documentPath, StringComparison.OrdinalIgnoreCase) ||
            string.Equals(doc.PathName, documentPath, StringComparison.OrdinalIgnoreCase));
    }
}
