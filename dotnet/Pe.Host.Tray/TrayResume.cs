using System.Text.Json;
using System.Text.RegularExpressions;

namespace Pe.Host.Tray;

/**
 * Where the window was when its host went away, so an update reopens the app where the person was.
 * The tray dies with its host and the successor host starts a new one: the old tray writes the route
 * it was showing, the new one takes it once, within the time an update takes. Nothing else reads it.
 */
internal static class TrayResume {
    internal static readonly TimeSpan MaxAge = TimeSpan.FromMinutes(5);
    private sealed record Memory(string Route, DateTimeOffset SavedAtUtc, [property: System.Text.Json.Serialization.JsonRequired] Guid? UpdateRequestId);

    internal static void Save(string path, string route, DateTimeOffset now, Guid? updateRequestId = null) {
        try {
            TrayState.Save(path, new Memory(route, now, updateRequestId));
        } catch (Exception error) when (error is IOException or UnauthorizedAccessException) { }
    }

    /** The saved route when it is fresh and a canonical window path. Only a valid record is consumed. */
    internal static string? Take(string path, DateTimeOffset now, Guid? recoveryRequestId = null) {
        try {
            if (!File.Exists(path)) return null;
            var memory = JsonSerializer.Deserialize<Memory>(File.ReadAllText(path), new JsonSerializerOptions(JsonSerializerDefaults.Web));
            if (memory is not { Route: { } route } || !TrayLaunch.IsCanonicalRoute(route) ||
                memory.SavedAtUtc == default) return null;
            // Consuming a valid resume is a save. Rejected bytes stay in place.
            TrayState.Save<Memory?>(path, null);
            if (memory.UpdateRequestId is { } requestId)
                return requestId == recoveryRequestId ? route : null;
            var age = now - memory.SavedAtUtc;
            return age >= TimeSpan.Zero && age <= MaxAge ? route : null;
        } catch (Exception error) when (error is IOException or UnauthorizedAccessException or JsonException) {
            return null;
        }
    }

    /** The window's page as a route: the shell marker the tray itself adds is not where the person was. */
    internal static string RouteOf(Uri source) {
        var query = Regex.Replace(source.Query, @"(?<=[?&])shell=tray(&|$)", "").TrimEnd('&');
        return source.AbsolutePath + (query is "" or "?" ? "" : query) + source.Fragment;
    }
}
