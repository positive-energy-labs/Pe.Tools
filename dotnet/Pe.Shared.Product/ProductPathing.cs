using System.Globalization;
using System.Text.RegularExpressions;

namespace Pe.Shared.Product;

public enum HomeTier { User, Project, Firm }

public enum HomeEntry { Missing, Directory, File, Link, Unreadable }

public enum ProjectHomeRefusal {
    NoPointer, NoFirmHome, InvalidPointer, ProjectMissing, OutsideSharedRoot, ChildFile, ChildLink, ChildUnreadable, FirmAlias,
}

public sealed record ProjectHomeAcceptance(string? Root, ProjectHomeRefusal? Refusal) {
    internal static ProjectHomeAcceptance Refuse(ProjectHomeRefusal reason) => new(null, reason);
}

public sealed record ProductHomes(string User, string? Project, string? Firm, string? SharedDriveRoot) {
    public IReadOnlyList<string> List => new[] { this.User, this.Project, this.Firm }.OfType<string>().ToList();
    public string? FirmSettingsDir => this.Firm is null ? null : Path.Combine(this.Firm, ProductPathNames.HomeSettingsDirectoryName);
    public string? FirmPreferencesPath => this.FirmSettingsDir is null ? null : Path.Combine(this.FirmSettingsDir, ProductPathNames.PreferencesFileName);
    public string? FirmKeysPath => this.Firm is null ? null : Path.Combine(this.Firm, ProductPathNames.KeysFileName);
}

public static class ProductPathing {
    public static string StateRoot(ProductLane lane, string ownerRoot, string? productHome, string? sharedRoot = null, string? userRoot = null) {
        if (!Path.IsPathRooted(ownerRoot))
            throw new ArgumentException($"A {lane} runtime needs an absolute owner root.", nameof(ownerRoot));
        if (lane == ProductLane.Installed && !string.IsNullOrWhiteSpace(productHome))
            throw new ArgumentException($"An installed runtime does not run under {ProductPathNames.ProductHomeVariable}; unset it, or use a dev session.", nameof(productHome));
        var overridden = !string.IsNullOrWhiteSpace(productHome);
        var stateOwner = Path.GetFullPath(overridden ? productHome!.Trim() : ownerRoot);
        var root = overridden ? Path.Combine(stateOwner, ProductPathNames.LocalStateDirectoryName)
            : lane == ProductLane.Dev ? Path.Combine(stateOwner, ".artifacts", "pe-tools") : ownerRoot;
        foreach (var (fence, name) in new[] { (sharedRoot, ProductPathNames.SharedRootVariable), (overridden ? null : userRoot, "the user content root") }) {
            if (string.IsNullOrWhiteSpace(fence)) continue;
            var home = Path.GetFullPath(fence!.Trim());
            if (IsAtOrUnder(root, home))
                throw new ArgumentException($"Machine state root '{root}' cannot be at or under {name} '{home}'.");
        }
        return root;
    }

    public static string UserRoot(string? productHome = null) {
        var explicitHome = string.IsNullOrWhiteSpace(productHome) ? ToldHome(ProductPathNames.ProductHomeVariable, ChosenHomes().User) : productHome;
        return string.IsNullOrWhiteSpace(explicitHome) ? DocumentsUserRoot : Path.GetFullPath(explicitHome!.Trim());
    }

    private static string? ToldHome(string variable, string? chosen) =>
        SessionHome.Current is { } lent ? variable == ProductPathNames.ProductHomeVariable ? lent.User : lent.Shared :
        Environment.GetEnvironmentVariable(variable) is { } told && !string.IsNullOrWhiteSpace(told) ? told : chosen;

    private static (string? Firm, string? User) ChosenHomes() {
        var path = ProductRuntimeLayout.Configured?.State.HomesConfigPath;
        try { return path is not null && File.Exists(path) ? HomesConfig(File.ReadAllText(path)) : (null, null); }
        catch (Exception exception) when (exception is IOException or UnauthorizedAccessException) { return (null, null); }
    }

    private static readonly Regex HomesConfigField = new(@"""(firm|user)""\s*:\s*""((?:[^""\\]|\\.)*)""", RegexOptions.CultureInvariant);

    public static (string? Firm, string? User) HomesConfig(string? text) {
        string? Field(string name) => HomesConfigField.Matches(text ?? string.Empty).Cast<Match>()
            .Where(match => match.Groups[1].Value == name)
            .Select(match => Regex.Unescape(match.Groups[2].Value).Trim())
            .FirstOrDefault(value => value.Length > 0 && Path.IsPathRooted(value));
        return (Field("firm"), Field("user"));
    }

    public static string DocumentsUserRoot =>
        Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.MyDocuments), ProductIdentity.ProductName);

    public static ProductHomes Homes(string? pointer = null) => Homes(
        ToldHome(ProductPathNames.ProductHomeVariable, ChosenHomes().User),
        ToldHome(ProductPathNames.SharedRootVariable, ChosenHomes().Firm),
        Directory.Exists, EntryAt, RealDirectory, pointer);

    public static ProductHomes Homes(string? productHome, string? sharedRoot,
        Func<string, bool> exists, Func<string, HomeEntry> entry, Func<string, string?> real, string? pointer) {
        var user = string.IsNullOrWhiteSpace(productHome) ? DocumentsUserRoot : Path.GetFullPath(productHome!.Trim());
        var candidate = string.IsNullOrWhiteSpace(sharedRoot) ? ProductPathNames.DefaultFirmHome : Path.GetFullPath(sharedRoot!.Trim());
        if (!exists(candidate)) return new ProductHomes(user, null, null, null);
        var sharedDriveRoot = Path.GetDirectoryName(Path.GetDirectoryName(candidate) ?? string.Empty);
        return new ProductHomes(user, AcceptProjectHome(pointer, candidate, entry, real).Root, candidate, sharedDriveRoot);
    }

    public static ProjectHomeAcceptance AcceptProjectHome(string? pointer, string? firm,
        Func<string, HomeEntry> entry, Func<string, string?> real) {
        if (string.IsNullOrEmpty(pointer)) return ProjectHomeAcceptance.Refuse(ProjectHomeRefusal.NoPointer);
        var sharedDriveRoot = string.IsNullOrEmpty(firm) ? null : Path.GetDirectoryName(Path.GetDirectoryName(firm) ?? string.Empty);
        if (string.IsNullOrEmpty(sharedDriveRoot)) return ProjectHomeAcceptance.Refuse(ProjectHomeRefusal.NoFirmHome);
        if (!IsProjectPointer(pointer)) return ProjectHomeAcceptance.Refuse(ProjectHomeRefusal.InvalidPointer);
        var segments = pointer!.Split('/');
        foreach (var depth in Enumerable.Range(1, segments.Length)) {
            var folder = entry(Path.Combine(new[] { sharedDriveRoot! }.Concat(segments.Take(depth)).ToArray()));
            if (folder == HomeEntry.Link) return ProjectHomeAcceptance.Refuse(ProjectHomeRefusal.OutsideSharedRoot);
            if (folder != HomeEntry.Directory) return ProjectHomeAcceptance.Refuse(ProjectHomeRefusal.ProjectMissing);
        }
        var root = Path.Combine(new[] { sharedDriveRoot! }.Concat(segments).Concat(new[] { ProductIdentity.ProductName }).ToArray());
        var child = entry(root);
        if (child is not (HomeEntry.Missing or HomeEntry.Directory))
            return ProjectHomeAcceptance.Refuse(child switch {
                HomeEntry.File => ProjectHomeRefusal.ChildFile,
                HomeEntry.Link => ProjectHomeRefusal.ChildLink,
                _ => ProjectHomeRefusal.ChildUnreadable,
            });
        if (child == HomeEntry.Directory) {
            if (real(root) is not { } at) return ProjectHomeAcceptance.Refuse(ProjectHomeRefusal.ChildUnreadable);
            if (real(firm!) is { } firmAt ? string.Equals(at, firmAt, StringComparison.Ordinal) : SamePath(root, firm!))
                return ProjectHomeAcceptance.Refuse(ProjectHomeRefusal.FirmAlias);
        } else if (SamePath(root, firm!)) return ProjectHomeAcceptance.Refuse(ProjectHomeRefusal.FirmAlias);
        return new ProjectHomeAcceptance(root, null);
    }

    private static bool SamePath(string a, string b) =>
        string.Equals(Path.GetFullPath(a), Path.GetFullPath(b), StringComparison.OrdinalIgnoreCase);

    private static readonly UnicodeCategory[] UnstableCategories = {
        UnicodeCategory.Control, UnicodeCategory.Format, UnicodeCategory.Surrogate,
        UnicodeCategory.LineSeparator, UnicodeCategory.ParagraphSeparator,
    };

    public static bool IsProjectPointer(string? pointer) =>
        !string.IsNullOrEmpty(pointer) && pointer!.Split('/').All(IsStableSegment);

    private static bool IsStableSegment(string segment) {
        if (segment.Length == 0 || segment.EndsWith(".", StringComparison.Ordinal)) return false;
        if (char.GetUnicodeCategory(segment[0]) == UnicodeCategory.SpaceSeparator
            || char.GetUnicodeCategory(segment[segment.Length - 1]) == UnicodeCategory.SpaceSeparator)
            return false;
        for (var index = 0; index < segment.Length; index += char.IsSurrogatePair(segment, index) ? 2 : 1) {
            if ("\\/:*?\"<>|".IndexOf(segment[index]) >= 0
                || UnstableCategories.Contains(CharUnicodeInfo.GetUnicodeCategory(segment, index)))
                return false;
        }
        return true;
    }

    internal static string? RealDirectory(string path) {
        try { return FinalPaths.FinalDirectory(path); }
        catch (Exception exception) when (exception is IOException or UnauthorizedAccessException
                                              or System.ComponentModel.Win32Exception) { return null; }
    }

    internal static HomeEntry EntryAt(string path) {
        try {
            var attributes = File.GetAttributes(path);
            return (attributes & FileAttributes.ReparsePoint) != 0 ? HomeEntry.Link
                : (attributes & FileAttributes.Directory) != 0 ? HomeEntry.Directory
                : HomeEntry.File;
        } catch (Exception exception) when (exception is FileNotFoundException or DirectoryNotFoundException) {
            return HomeEntry.Missing;
        } catch (Exception exception) when (exception is IOException or UnauthorizedAccessException) {
            return HomeEntry.Unreadable;
        }
    }

    private static bool IsAtOrUnder(string path, string root) =>
        (Path.GetFullPath(path).TrimEnd(Path.DirectorySeparatorChar, Path.AltDirectorySeparatorChar) + Path.DirectorySeparatorChar)
        .StartsWith(root.TrimEnd(Path.DirectorySeparatorChar, Path.AltDirectorySeparatorChar) + Path.DirectorySeparatorChar, StringComparison.OrdinalIgnoreCase);

    public static string InstalledNamespace => Path.Combine(
        Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), ProductIdentity.VendorName, ProductIdentity.ProductName);

    public const string MachinePropsImport = @"$(LOCALAPPDATA)\" + ProductIdentity.VendorName + @"\" + ScriptingWorkspaceLayout.MachinePropsFileName;

    // TODO: 2026-12-21 Isolate editor imports per checkout if concurrent bootstraps must coexist. The last bootstrap sets references for all years.
    public static string MachinePropsPath => Path.Combine(
        Environment.GetEnvironmentVariable("LOCALAPPDATA") is { } local && !string.IsNullOrWhiteSpace(local)
            ? local
            : Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData),
        ProductIdentity.VendorName, ScriptingWorkspaceLayout.MachinePropsFileName);

    public static string ResolveApplicationData(string? applicationData) =>
        string.IsNullOrWhiteSpace(applicationData)
            ? Environment.GetFolderPath(Environment.SpecialFolder.ApplicationData)
            : Path.GetFullPath(applicationData);

    public static string ResolveSafeSubDirectoryPath(string rootPath, string? subdirectory, string paramName) {
        var normalized = NormalizeRelativePath(subdirectory, paramName);
        if (string.IsNullOrWhiteSpace(normalized))
            return Path.GetFullPath(rootPath);

        var root = Path.GetFullPath(rootPath);
        var combined = Path.GetFullPath(Path.Combine(root, normalized.Replace('/', Path.DirectorySeparatorChar)));
        EnsurePathUnderRoot(combined, root, paramName);
        return combined;
    }

    public static string ResolveSafeRelativeFilePath(string rootPath, string relativePath, string paramName) {
        var normalized = NormalizeRelativePath(relativePath, paramName);
        if (string.IsNullOrWhiteSpace(normalized))
            throw new ArgumentException("Relative path is required.", paramName);

        var root = Path.GetFullPath(rootPath);
        var combined = Path.GetFullPath(Path.Combine(root, normalized.Replace('/', Path.DirectorySeparatorChar)));
        EnsurePathUnderRoot(combined, root, paramName);
        return combined;
    }

    public static string NormalizeRelativePath(string? input, string paramName) {
        if (Path.IsPathRooted(input ?? string.Empty))
            throw new ArgumentException("Rooted paths are not allowed.", paramName);

        var normalized = input?.Replace('\\', '/').Trim('/') ?? string.Empty;
        if (string.IsNullOrWhiteSpace(normalized))
            return string.Empty;

        var segments = normalized.Split(new[] { '/' }, StringSplitOptions.RemoveEmptyEntries)
            .Select(segment => segment.Trim())
            .Where(segment => segment.Length > 0)
            .ToArray();
        var invalidSegment = segments.FirstOrDefault(segment =>
            segment == "." ||
            segment == ".." ||
            segment.IndexOfAny(Path.GetInvalidFileNameChars()) >= 0
        );
        if (!string.IsNullOrWhiteSpace(invalidSegment))
            throw new ArgumentException($"Invalid relative path segment '{invalidSegment}'.", paramName);

        return string.Join("/", segments);
    }

    private static void EnsurePathUnderRoot(string path, string rootPath, string paramName) {
        var normalizedRoot = Path.GetFullPath(rootPath).TrimEnd(Path.DirectorySeparatorChar, Path.AltDirectorySeparatorChar) + Path.DirectorySeparatorChar;
        var normalizedPath = Path.GetFullPath(path);
        if (!normalizedPath.StartsWith(normalizedRoot, StringComparison.OrdinalIgnoreCase))
            throw new ArgumentException("Path escapes the configured root.", paramName);
    }
}
