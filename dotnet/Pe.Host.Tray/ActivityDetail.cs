using System.Diagnostics;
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
            if (Task.WaitAny([reading], BudgetMs) == 0 && reading.Status == TaskStatus.RanToCompletion)
                detail = new(reading.Result);
        }
        if (window == _window && title == _title)
            foreach (var entry in _last)
                if (!detail.ContainsKey(entry.Key))
                    detail[entry.Key] = entry.Value;
        (_window, _title, _last) = (window, title, detail);
        return detail;
    }

    private Dictionary<string, string> Settled(nint window, DetailRow[] rows) {
        Dictionary<string, string> detail = [];
        foreach (var row in rows) {
            try {
                if (Value(window, row) is { } value && !detail.ContainsKey(row.Field))
                    detail[row.Field] = value;
            } catch (Exception e) when (e is ElementNotAvailableException or InvalidOperationException
                                             or COMException or ArgumentException or TimeoutException
                                             or UnauthorizedAccessException) {
                _found.Remove((window, row));
            }
        }
        return detail;
    }

    private string? Value(nint window, DetailRow row) {
        var now = Stopwatch.GetTimestamp() * 1000 / Stopwatch.Frequency;
        if (!_found.TryGetValue((window, row), out var hit) || (hit.Element is null && now - hit.At > RetryMissingMs)) {
            if (_found.Count >= 64) _found.Clear();
            var root = AutomationElement.FromHandle(window);
            var scope = ScopeSelector(row) is { } scopeCondition
                ? row.ScopeDepth is { } depth
                    ? FindShallowFirst(root, scopeCondition, depth)
                    : root.FindFirst(TreeScope.Descendants, scopeCondition)
                : root;
            hit = (scope is null ? null : row.Selected ? scope : FindElement(scope, row), now);
            _found[(window, row)] = hit;
        }
        if (hit.Element is not { } cached) return null;
        var element = row.Selected ? FindElement(cached, row) : cached;
        if (element is null) return null;
        if (row.Editable && element.Current.HasKeyboardFocus) return null;
        if (row.Read == DetailRead.Name) return ActivityDetailRules.Clean(row.Kind, element.Current.Name, row.NamePrefix);
        var pattern = (ValuePattern)element.GetCurrentPattern(ValuePattern.Pattern);
        return ActivityDetailRules.Clean(row.Kind, pattern.Current.Value, row.NamePrefix);
    }

    private static AutomationElement? FindShallowFirst(AutomationElement root, Condition condition, int maxDepth) {
        var frontier = new Queue<(AutomationElement Element, int Depth)>();
        frontier.Enqueue((root, 0));
        var visited = 0;
        while (frontier.Count > 0 && visited++ < 64) {
            var (node, depth) = frontier.Dequeue();
            if (node.FindFirst(TreeScope.Children, condition) is { } match) return match;
            if (depth + 1 >= maxDepth) continue;
            foreach (AutomationElement child in node.FindAll(TreeScope.Children, Condition.TrueCondition))
                frontier.Enqueue((child, depth + 1));
        }
        return root.FindFirst(TreeScope.Descendants, condition);
    }

    private static AutomationElement? FindElement(AutomationElement scope, DetailRow row) {
        var condition = Selector(row);
        if (row.ClassPrefix is null && row.NamePrefix is null)
            return scope.FindFirst(TreeScope.Descendants, condition);
        foreach (AutomationElement candidate in scope.FindAll(TreeScope.Descendants, condition)) {
            var current = candidate.Current;
            if (row.ClassPrefix is { } classPrefix && !current.ClassName.StartsWith(classPrefix, StringComparison.Ordinal))
                continue;
            if (row.NamePrefix is { } namePrefix && !current.Name.StartsWith(namePrefix, StringComparison.Ordinal))
                continue;
            return candidate;
        }
        return null;
    }

    private static Condition? ScopeSelector(DetailRow row) {
        List<Condition> parts = [];
        if (row.ScopeType is { } type) parts.Add(new PropertyCondition(AutomationElement.ControlTypeProperty, ParseControlType(type)));
        if (row.ScopeName is { } name) parts.Add(new PropertyCondition(AutomationElement.NameProperty, name));
        if (row.ScopeClass is { } cls) parts.Add(new PropertyCondition(AutomationElement.ClassNameProperty, cls));
        return parts.Count == 0 ? null : parts.Count == 1 ? parts[0] : new AndCondition([.. parts]);
    }

    private static Condition Selector(DetailRow row) {
        List<Condition> parts = [];
        if (row.ClassName is { } name) parts.Add(new PropertyCondition(AutomationElement.ClassNameProperty, name));
        if (row.AutomationId is { } id) parts.Add(new PropertyCondition(AutomationElement.AutomationIdProperty, id));
        if (row.Selected) parts.Add(new PropertyCondition(SelectionItemPattern.IsSelectedProperty, true));
        return parts.Count == 0 ? Condition.TrueCondition : parts.Count == 1 ? parts[0] : new AndCondition([.. parts]);
    }

    private static ControlType ParseControlType(string name) => name switch {
        "ToolBar" => ControlType.ToolBar,
        "StatusBar" => ControlType.StatusBar,
        "Tab" => ControlType.Tab,
        "Pane" => ControlType.Pane,
        _ => throw new ArgumentOutOfRangeException(nameof(name), name, null),
    };
}
