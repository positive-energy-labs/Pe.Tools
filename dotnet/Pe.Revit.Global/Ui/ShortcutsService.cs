using Pe.Shared.StorageRuntime;
using System.Text.RegularExpressions;
using System.Xml.Linq;
using UIFramework;
using UIFrameworkServices;

namespace Pe.Revit.Global.Ui;

public class ShortcutsService {
    private static readonly Lazy<ShortcutsService> _instance = new(() => new ShortcutsService());
    private string? _cachedFilePath;

    private DateTime _lastFileModified;
    private Dictionary<string, ShortcutInfo>? _shortcuts;
    private bool _uiFrameworkCommandsLoaded;

    private ShortcutsService() { }

    public static ShortcutsService Instance => _instance.Value;


    public Dictionary<string, ShortcutInfo> GetAllShortcuts() {
        this._shortcuts ??= this.LoadShortcutsFromXml();
        return this._shortcuts;
    }

    public Result<ShortcutInfo> GetShortcutInfo(string commandId) {
        var shortcuts = this.GetAllShortcuts();
        return shortcuts.TryGetValue(commandId, out var shortcutInfo)
            ? shortcutInfo
            : new InvalidOperationException($"Shortcut not found for command ID: {commandId}");
    }

    public List<string> GetLiveShortcuts(string commandId) {
        try {
            this.EnsureUIFrameworkCommandsLoaded();

            if (!ShortcutsHelper.Commands.TryGetValue(commandId, out var shortcutItem))
                return [];

            var rep = shortcutItem.ShortcutsRep;
            if (string.IsNullOrEmpty(rep))
                return [];

            return rep.Split('#')
                .Where(s => !string.IsNullOrWhiteSpace(s))
                .ToList();
        } catch {
            return [];
        }
    }

    private void EnsureUIFrameworkCommandsLoaded() {
        if (this._uiFrameworkCommandsLoaded) return;

        try {
            ShortcutsHelper.LoadCommands();
            this._uiFrameworkCommandsLoaded = true;
        } catch {
        }
    }

    private void ClearXmlCache() {
        this._shortcuts = null;
        this._lastFileModified = default;
    }



#if REVIT2025_OR_GREATER
    internal void SeedDefaultShortcut(string commandTypeName, string shortcut, string markerPath) {
        if (File.Exists(markerPath)) return;
        var shortcutsPath = ShortcutsHelper.ShortcutFileName;
        XDocument? saved;
        try { saved = XDocument.Load(shortcutsPath, LoadOptions.PreserveWhitespace); }
        catch (FileNotFoundException) { saved = null; }
        if (saved is not null && (saved.Root?.Name != "Shortcuts" || !saved.Root.Elements("ShortcutItem").Any()))
            throw new InvalidDataException("Revit's keyboard shortcut file has an unexpected format.");

        this.EnsureUIFrameworkCommandsLoaded();
        if (!this._uiFrameworkCommandsLoaded)
            throw new InvalidOperationException("Revit's keyboard shortcut registry is unavailable.");
        var commands = ShortcutsHelper.Commands;
        var commandId = commands.Keys.SingleOrDefault(id =>
            id.StartsWith("CustomCtrl_%", StringComparison.Ordinal) &&
            id.EndsWith("%" + commandTypeName, StringComparison.Ordinal));
        if (commandId is null)
            throw new InvalidOperationException($"Revit's keyboard shortcut registry has no entry for {commandTypeName}.");

        var command = commands[commandId];
        var savedItems = saved?.Root?.Elements("ShortcutItem").ToArray() ?? [];
        var savedCommand = savedItems.SingleOrDefault(item => IsTarget((string?)item.Attribute("CommandId")));
        var otherBindings = commands.Where(pair => !IsTarget(pair.Key)).Select(pair => pair.Value.ShortcutsRep)
            .Concat(savedItems.Where(item => !IsTarget((string?)item.Attribute("CommandId")))
                .Select(item => (string?)item.Attribute("Shortcuts")));
        var decision = ShortcutDefaultSeed.Decide(File.Exists(markerPath), shortcut,
            [command.ShortcutsRep, (string?)savedCommand?.Attribute("Shortcuts")], otherBindings);

        if (!ShortcutDefaultSeed.Complete(markerPath, decision, () => {
                saved ??= new XDocument(new XElement("Shortcuts", commands.Values
                    .Where(item => item.CommandId != commandId && !item.IsReserved && !string.IsNullOrWhiteSpace(item.ShortcutsRep))
                    .Select(item => ShortcutElement(item.CommandId, item.CommandName, item.ShortcutsRep, item.CommandPaths))));
                if (savedCommand is null)
                    saved.Root!.Add(ShortcutElement(commandId, command.CommandName, shortcut, command.CommandPaths));
                else
                    savedCommand.SetAttributeValue("Shortcuts", shortcut);
                using var output = new MemoryStream();
                saved.Save(output, System.Xml.Linq.SaveOptions.DisableFormatting);
                StoredFile.WriteAtomic(shortcutsPath, output.ToArray(), overwrite: true);
            })) return;

        this.ClearXmlCache();
        command.ShortcutsRep = shortcut;
        KeyboardShortcutService.applyShortcutChanges(new() { [commandId] = command });

        bool IsTarget(string? id) => string.Equals(id, commandId, StringComparison.OrdinalIgnoreCase);

        static XElement ShortcutElement(string id, string name, string keys, string paths) =>
            new("ShortcutItem", new XAttribute("CommandId", id), new XAttribute("CommandName", name ?? ""),
                new XAttribute("Shortcuts", keys), new XAttribute("Paths", paths ?? ""));
    }
#endif

    public Result<bool> SetShortcuts(string commandId, List<string> shortcuts) {
        if (string.IsNullOrEmpty(commandId))
            return new ArgumentNullException(nameof(commandId), "Command ID cannot be null or empty");

        try {
            this.EnsureUIFrameworkCommandsLoaded();

            if (!ShortcutsHelper.Commands.TryGetValue(commandId, out var shortcutItem)) {
                return new InvalidOperationException(
                    $"Command not found in shortcuts registry: {commandId}. " +
                    "The command may not be registered or may not support shortcuts.");
            }

            var shortcutsRep = shortcuts.Count > 0
                ? string.Join("#", shortcuts.Where(s => !string.IsNullOrWhiteSpace(s)))
                : null;

            shortcutItem.ShortcutsRep = shortcutsRep;

            KeyboardShortcutService.applyShortcutChanges(ShortcutsHelper.Commands);

            this.ClearXmlCache();

            return true;
        } catch (Exception ex) {
            Console.WriteLine($"Failed to update shortcuts for {commandId}: {ex.Message}");
            return new InvalidOperationException($"Failed to update shortcuts: {ex.Message}", ex);
        }
    }

    public Result<bool> AddShortcut(string commandId, string shortcut) {
        if (string.IsNullOrWhiteSpace(shortcut))
            return new ArgumentNullException(nameof(shortcut), "Shortcut cannot be null or empty");

        try {
            var shortcuts = this.GetLiveShortcuts(commandId);

            if (shortcuts.Any(s => s.Equals(shortcut, StringComparison.OrdinalIgnoreCase)))
                return new InvalidOperationException($"Shortcut '{shortcut}' already exists for this command");

            shortcuts.Add(shortcut.ToUpperInvariant());

            return this.SetShortcuts(commandId, shortcuts);
        } catch (Exception ex) {
            return new InvalidOperationException($"Failed to add shortcut: {ex.Message}", ex);
        }
    }

    public Result<bool> RemoveShortcut(string commandId, string shortcut) {
        if (string.IsNullOrWhiteSpace(shortcut))
            return new ArgumentNullException(nameof(shortcut), "Shortcut cannot be null or empty");

        try {
            var shortcuts = this.GetLiveShortcuts(commandId);

            if (shortcuts.Count == 0)
                return new InvalidOperationException("Command has no shortcuts to remove");

            var removed = shortcuts.RemoveAll(s => s.Equals(shortcut, StringComparison.OrdinalIgnoreCase));

            if (removed == 0)
                return new InvalidOperationException($"Shortcut '{shortcut}' not found for this command");

            return this.SetShortcuts(commandId, shortcuts);
        } catch (Exception ex) {
            return new InvalidOperationException($"Failed to remove shortcut: {ex.Message}", ex);
        }
    }

    public Result<bool> ClearShortcuts(string commandId) =>
        this.SetShortcuts(commandId, []);



    private Result<string> GetShortcutsFilePath() {
        if (!string.IsNullOrEmpty(this._cachedFilePath) && File.Exists(this._cachedFilePath))
            return this._cachedFilePath;

        var revitVersion = RevitUiSession.CurrentUIApplication.Application.VersionNumber;
        if (revitVersion == null)
            return new InvalidOperationException("Revit version not found");

        var appData = Environment.GetFolderPath(Environment.SpecialFolder.ApplicationData);
        var version = $"Autodesk Revit {revitVersion}";
        var fullPath = Path.Combine(appData, "Autodesk", "Revit", version, "KeyboardShortcuts.xml");

        if (!File.Exists(fullPath))
            return new InvalidOperationException("Keyboard shortcuts file not found");

        this._cachedFilePath = fullPath;
        return fullPath;
    }

    private Dictionary<string, ShortcutInfo> LoadShortcutsFromXml() {
        var shortcuts = new Dictionary<string, ShortcutInfo>(StringComparer.OrdinalIgnoreCase);
        var (filePath, pathErr) = this.GetShortcutsFilePath();

        if (pathErr is not null || string.IsNullOrEmpty(filePath))
            return shortcuts;

        try {
            var doc = XDocument.Load(filePath);
            var shortcutItems = doc.Descendants("ShortcutItem");

            foreach (var item in shortcutItems) {
                var commandId = item.Attribute("CommandId")?.Value;
                var commandName = item.Attribute("CommandName")?.Value;
                var shortcutsAttr = item.Attribute("Shortcuts")?.Value;
                var pathsAttr = item.Attribute("Paths")?.Value;

                if (!string.IsNullOrEmpty(commandId)) {
                    var shortcutInfo = new ShortcutInfo {
                        CommandId = commandId,
                        CommandName = DecodeHtmlEntities(commandName ?? string.Empty),
                        Shortcuts = ParseShortcutString(shortcutsAttr),
                        Paths = ParsePathsString(pathsAttr)
                    };

                    shortcuts[commandId] = shortcutInfo;
                }
            }

            this._lastFileModified = File.GetLastWriteTimeUtc(filePath);
        } catch (Exception ex) {
            Console.WriteLine($"Error loading keyboard shortcuts: {ex.Message}");
        }

        return shortcuts;
    }

    private static List<string> ParseShortcutString(string? shortcutsAttr) =>
        string.IsNullOrEmpty(shortcutsAttr)
            ? []
            : shortcutsAttr.Split('#').Where(s => !string.IsNullOrWhiteSpace(s)).ToList();

    private static List<string> ParsePathsString(string? pathsAttr) =>
        string.IsNullOrEmpty(pathsAttr)
            ? []
            : pathsAttr
                .Split(';')
                .Where(s => !string.IsNullOrWhiteSpace(s))
                .Select(s => DecodeHtmlEntities(s.Trim()))
                .ToList();

    private static string DecodeHtmlEntities(string text) {
        if (string.IsNullOrEmpty(text))
            return text;

        var decoded = text.Replace("&gt;", ">")
            .Replace("&amp;", "&")
            .Replace("&lt;", "<")
            .Replace("&quot;", "\"")
            .Replace("&#xA;", " ")
            .Replace("\n", " ")
            .Replace("\r", " ");

        return Regex.Replace(decoded, @"\s+", " ").Trim();
    }

}

internal enum ShortcutSeedDecision { AlreadyDecided, PreserveBindings, Assign }

internal static class ShortcutDefaultSeed {
    internal static ShortcutSeedDecision Decide(bool markerExists, string shortcut, IEnumerable<string?> targetBindings,
        IEnumerable<string?> otherBindings) {
        if (markerExists) return ShortcutSeedDecision.AlreadyDecided;
        return Keys(targetBindings).Any() || Keys(otherBindings).Contains(shortcut, StringComparer.OrdinalIgnoreCase)
            ? ShortcutSeedDecision.PreserveBindings
            : ShortcutSeedDecision.Assign;
    }

    private static IEnumerable<string> Keys(IEnumerable<string?> bindings) =>
        bindings.OfType<string>().SelectMany(binding => binding.Split('#'))
            .Where(key => !string.IsNullOrWhiteSpace(key)).Select(key => key.Trim());

    internal static bool Complete(string markerPath, ShortcutSeedDecision decision, Action persistBinding) {
        if (decision == ShortcutSeedDecision.AlreadyDecided) return false;
        try { StoredFile.WriteAtomic(markerPath, []); }
        catch (IOException) when (File.Exists(markerPath)) { return false; }
        if (decision == ShortcutSeedDecision.PreserveBindings) return false;
        try {
            persistBinding();
            return true;
        } catch {
            File.Delete(markerPath);
            throw;
        }
    }
}

public class ShortcutInfo {
    public required string CommandId { get; set; }
    public required string CommandName { get; set; }
    public List<string> Shortcuts { get; set; } = [];
    public List<string> Paths { get; set; } = [];
}
