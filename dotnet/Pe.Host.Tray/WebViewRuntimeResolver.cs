using Microsoft.Web.WebView2.Core;

namespace Pe.Host.Tray;

internal static class WebViewRuntimeResolver {
    internal static IReadOnlyList<string> DefaultRuntimeRoots() {
        var roots = new List<string>();
        foreach (var special in new[] {
            Environment.SpecialFolder.ProgramFilesX86,
            Environment.SpecialFolder.ProgramFiles,
            Environment.SpecialFolder.LocalApplicationData,
        }) {
            var baseDir = Environment.GetFolderPath(special);
            if (!string.IsNullOrWhiteSpace(baseDir)) {
                var candidate = Path.Combine(baseDir, "Microsoft", "EdgeWebView", "Application");
                if (!roots.Contains(candidate, StringComparer.OrdinalIgnoreCase)) roots.Add(candidate);
            }
        }
        return roots;
    }

    /**
     * Resolves WebView2 runtime discovery. Returns null when the standard Evergreen
     * registry lookup succeeds (normal desktop), or falls back to the newest valid
     * on-disk EdgeWebView version folder when registry metadata is skewed (e.g. Windows
     * Sandbox registering pv=158 while version 159 is on disk). Throws if none works.
     */
    internal static string? ResolveBrowserExecutableFolder() =>
        ResolveBrowserExecutableFolder(
            DefaultRuntimeRoots(),
            folder => CoreWebView2Environment.GetAvailableBrowserVersionString(folder),
            Directory.Exists,
            Directory.EnumerateDirectories,
            File.Exists);

    internal static string? ResolveBrowserExecutableFolder(
        IEnumerable<string> roots,
        Func<string?, string> getAvailableVersion,
        Func<string, bool> directoryExists,
        Func<string, IEnumerable<string>> enumerateDirectories,
        Func<string, bool> fileExists) {
        Exception? defaultError = null;
        try {
            var version = getAvailableVersion(null);
            if (!string.IsNullOrWhiteSpace(version)) return null;
        } catch (Exception error) when (error is WebView2RuntimeNotFoundException or FileNotFoundException) {
            defaultError = error;
        }

        var candidates = new List<(Version Version, string Folder)>();
        foreach (var root in roots) {
            if (!directoryExists(root)) continue;
            IEnumerable<string> subdirs;
            try { subdirs = enumerateDirectories(root); }
            catch (Exception error) when (error is IOException or UnauthorizedAccessException) { continue; }
            foreach (var dir in subdirs) {
                var name = Path.GetFileName(dir);
                if (!Version.TryParse(name, out var parsed)) continue;
                if (!fileExists(Path.Combine(dir, "msedgewebview2.exe"))) continue;
                candidates.Add((parsed, dir));
            }
        }

        foreach (var (_, folder) in candidates.OrderByDescending(c => c.Version)) {
            try {
                var version = getAvailableVersion(folder);
                if (!string.IsNullOrWhiteSpace(version)) return folder;
            } catch (Exception error) when (error is WebView2RuntimeNotFoundException or FileNotFoundException) { }
        }

        if (defaultError is not null) throw defaultError;
        throw new WebView2RuntimeNotFoundException("No usable Microsoft Edge WebView2 runtime was found.");
    }
}
