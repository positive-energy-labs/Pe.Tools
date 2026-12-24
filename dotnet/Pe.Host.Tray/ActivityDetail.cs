using System.Runtime.InteropServices;
using System.Windows.Automation;

namespace Pe.Host.Tray;

internal sealed class ActivityDetail {
    private const int BudgetMs = 250;
    private const long RetryMissingMs = 60_000;
    private readonly Dictionary<(nint Window, DetailRow Row), (AutomationElement? Element, long At)> _found = [];
    private Task<Dictionary<string, string>>? _reading;
    private nint _window;
    private string _title = "";
    private Dictionary<string, string> _last = [];

    internal Dictionary<string, string> Read(nint window, string app, string title) {
        var rows = ActivityDetailRules.For(app);
        if (rows.Length == 0) return [];
        Dictionary<string, string> detail = [];
        if (_reading is null or { IsCompleted: true }) {
            var reading = _reading = Task.Run(() => Settled(window, rows));
            if (Task.WaitAny([reading], BudgetMs) == 0 && reading.IsCompletedSuccessfully)
                detail = new(reading.Result);
        }
        if (window == _window && title == _title)
            foreach (var (field, value) in _last) detail.TryAdd(field, value);
        (_window, _title, _last) = (window, title, detail);
        return detail;
    }

    private Dictionary<string, string> Settled(nint window, DetailRow[] rows) {
        Dictionary<string, string> detail = [];
        foreach (var row in rows) {
            try {
                if (Value(window, row) is { } value) detail.TryAdd(row.Field, value);
            } catch (Exception e) when (e is ElementNotAvailableException or InvalidOperationException
                                             or COMException or ArgumentException or TimeoutException
                                             or UnauthorizedAccessException) {
                _found.Remove((window, row));
            }
        }
        return detail;
    }

    private string? Value(nint window, DetailRow row) {
        var now = Environment.TickCount64;
        if (!_found.TryGetValue((window, row), out var hit) || (hit.Element is null && now - hit.At > RetryMissingMs)) {
            if (_found.Count >= 64) _found.Clear();
            hit = (AutomationElement.FromHandle(window).FindFirst(TreeScope.Descendants, Selector(row)), now);
            _found[(window, row)] = hit;
        }
        if (hit.Element is not { } element) return null;
        if (row.Read == DetailRead.Name) return ActivityDetailRules.Clean(row.Kind, element.Current.Name);
        if (element.Current.HasKeyboardFocus) return null;
        var pattern = (ValuePattern)element.GetCurrentPattern(ValuePattern.Pattern);
        return ActivityDetailRules.Clean(row.Kind, pattern.Current.Value);
    }

    private static Condition Selector(DetailRow row) {
        List<Condition> parts = [];
        if (row.ClassName is { } name) parts.Add(new PropertyCondition(AutomationElement.ClassNameProperty, name));
        if (row.AutomationId is { } id) parts.Add(new PropertyCondition(AutomationElement.AutomationIdProperty, id));
        return parts.Count == 1 ? parts[0] : new AndCondition([.. parts]);
    }
}
