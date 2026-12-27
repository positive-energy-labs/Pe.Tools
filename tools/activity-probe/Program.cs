using Pe.Host.Tray;
using System.Diagnostics;
using System.Runtime.InteropServices;
using System.Text;
using System.Text.Json;
using System.Windows.Automation;

const string Usage = """
    activity-probe: what the Tray's activity sampler reads on this desktop. It only reads; it never clicks, types or moves focus.

      sample [count] [seconds]   print the line the Tray would send for the window in front, every [seconds] (default 1 sample, 5 s)
      windows                    read the detail table against every visible window, in front or not, with the time each read took
      tree <process>             list the UI Automation elements of that process's windows (class, automation id, type, lengths only)
                                 so a new row can be written in dotnet/Pe.Host.Tray/ActivityDetailRules.cs

    Timings go to stderr, lines to stdout.
    """;

var timer = new Stopwatch();
switch (args.FirstOrDefault()) {
    case "sample": {
        var count = args.Length > 1 ? int.Parse(args[1]) : 1;
        var every = args.Length > 2 ? double.Parse(args[2]) : 5;
        var sampler = new ActivitySampler();
        var session = Guid.NewGuid();
        for (var sequence = 1; sequence <= count; sequence++) {
            var at = DateTimeOffset.UtcNow.ToUnixTimeMilliseconds();
            timer.Restart();
            var value = sampler.Observe(at, locked: false);
            Console.Error.WriteLine($"sample {sequence}: {timer.Elapsed.TotalMilliseconds:n1} ms");
            Console.WriteLine("activity " + JsonSerializer.Serialize(new { source = "tray", session, sequence, at, @event = value }));
            if (sequence < count) Thread.Sleep(TimeSpan.FromSeconds(every));
        }
        return 0;
    }
    case "windows": {
        foreach (var (window, process, title) in Windows()) {
            if (ActivityDetailRules.For(process.ProcessName).Length == 0) continue;
            var detail = new ActivityDetail();
            foreach (var pass in new[] { "first", "again" }) {
                if (pass == "again") Thread.Sleep(300);
                timer.Restart();
                var read = detail.Read(window, process.ProcessName, title);
                Console.Error.WriteLine($"{process.ProcessName} {window:x} {pass}: {timer.Elapsed.TotalMilliseconds:n1} ms");
                Console.WriteLine(JsonSerializer.Serialize(new { app = process.ProcessName, title, detail = read }));
            }
        }
        timer.Restart();
        var capture = ActivityCapture.Read();
        Console.Error.WriteLine($"capture: {timer.Elapsed.TotalMilliseconds:n1} ms");
        Console.WriteLine(JsonSerializer.Serialize(new { capture }));
        return 0;
    }
    case "tree" when args.Length == 2: {
        foreach (var (window, process, _) in Windows()) {
            if (!process.ProcessName.Equals(args[1], StringComparison.OrdinalIgnoreCase)) continue;
            Console.WriteLine($"window {window:x}");
            foreach (AutomationElement element in AutomationElement.FromHandle(window)
                         .FindAll(TreeScope.Descendants, Condition.TrueCondition)) {
                try {
                    var now = element.Current;
                    var value = element.TryGetCurrentPattern(ValuePattern.Pattern, out var pattern)
                        ? ((ValuePattern)pattern).Current.Value.Length.ToString() : "-";
                    Console.WriteLine($"  class={now.ClassName} id={now.AutomationId} type={now.ControlType.ProgrammaticName} name={now.Name.Length} value={value}");
                } catch (Exception e) when (e is ElementNotAvailableException or InvalidOperationException or COMException) { }
            }
        }
        return 0;
    }
    default:
        Console.Error.WriteLine(Usage);
        return args.Length == 0 || args[0] is "--help" or "-h" ? 0 : 2;
}

static List<(nint Window, Process Process, string Title)> Windows() {
    List<(nint, Process, string)> found = [];
    EnumWindows((window, state) => {
        var title = new StringBuilder(513);
        if (!IsWindowVisible(window) || GetWindowText(window, title, title.Capacity) == 0) return true;
        if (GetWindowThreadProcessId(window, out var pid) == 0) return true;
        try { found.Add((window, Process.GetProcessById(pid), title.ToString())); } catch (ArgumentException) { }
        return true;
    }, 0);
    return found;
}

[DllImport("user32.dll")] static extern bool EnumWindows(EnumWindowsProc callback, nint state);
[DllImport("user32.dll")] static extern bool IsWindowVisible(nint window);
[DllImport("user32.dll")] static extern uint GetWindowThreadProcessId(nint window, out int pid);
[DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern int GetWindowText(nint window, StringBuilder text, int length);

delegate bool EnumWindowsProc(nint window, nint state);
