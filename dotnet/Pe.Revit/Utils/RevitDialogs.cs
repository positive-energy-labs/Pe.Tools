using Autodesk.Revit.UI;
using Autodesk.Revit.UI.Events;
using Pe.Revit.Extensions.ProjDocument;

namespace Pe.Revit.Failures;

public static class RevitDialogs {
    public static readonly IReadOnlyDictionary<string, (int Answer, string Button)> KnownDialogs = new Dictionary<string, (int, string)>(StringComparer.Ordinal) {
        ["Dialog_Revit_DocWarnDialog"] = (3, "Cancel"),
        ["Dialog_Revit_ExtendedErrorDialog"] = ((int)TaskDialogResult.Cancel, "Cancel"),
        ["TaskDialog_Cannot_Find_Central_Model"] = ((int)TaskDialogResult.Close, "Close"),
        ["TaskDialog_Edit_Workset_At_Risk"] = ((int)TaskDialogResult.No, "No"),
        ["TaskDialog_Family_Already_Exists"] = ((int)TaskDialogResult.Cancel, "Cancel"),
        ["TaskDialog_Could_Not_Load_Family"] = ((int)TaskDialogResult.Close, "Close"),
        ["TaskDialog_Schedule_Must_Contain_One_Field"] = ((int)TaskDialogResult.Close, "Close")
    };

    public static T NoModal<T>(ICollection<(bool IsError, string Message)> handled, Func<T> run) {
        var ui = RevitUiSession.CurrentUIApplication;
        void OnDialog(object? sender, DialogBoxShowingEventArgs args) {
            var said = args switch {
                TaskDialogShowingEventArgs t => $": {t.Message}",
                MessageBoxShowingEventArgs m => $": {m.Message}",
                _ => ""
            };
            if (KnownDialogs.TryGetValue(args.DialogId, out var known)) {
                handled.Add((false, $"Answered Revit dialog '{args.DialogId}' with {known.Button}{said}"));
                args.OverrideResult(known.Answer);
                return;
            }
            handled.Add((false, $"Dismissed unknown Revit dialog '{args.DialogId}' with Cancel{said}. Add it to RevitDialogs.KnownDialogs."));
            args.OverrideResult((int)TaskDialogResult.Cancel);
        }

        ui.DialogBoxShowing += OnDialog;
        try { return run(); }
        finally { ui.DialogBoxShowing -= OnDialog; }
    }

}
