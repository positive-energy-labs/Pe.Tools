using System.Globalization;
using System.Net;
using System.Numerics;
using System.Text.Json;
using Microsoft.AspNetCore.Builder;
using Microsoft.AspNetCore.Hosting;
using Microsoft.AspNetCore.Http;
using Microsoft.Extensions.Hosting;
using Microsoft.Extensions.Logging;

namespace Pe.Space.Engine;

internal static class HttpServer {
    internal static async Task Run(int port, long maxBytes) {
        var builder = WebApplication.CreateSlimBuilder();
        builder.Logging.ClearProviders();
        builder.WebHost.ConfigureKestrel(kestrel => {
            kestrel.Listen(IPAddress.Loopback, port);
            kestrel.AddServerHeader = false;
            kestrel.Limits.MaxRequestBodySize = 32L << 20;
        });
        await using var app = builder.Build();
        var store = new WorldStore(maxBytes);
        app.Use(async (context, next) => {
            if (context.Request.Host.Host != "127.0.0.1") {
                context.Response.StatusCode = 400;
                return;
            }
            await next(context);
        });
        app.MapGet("/health", () => store.Access(store.Health));
        app.MapDelete("/worlds/{worldKey}", (string worldKey) => store.Access(() =>
            store.Delete(worldKey) ? Results.NoContent() : Results.NotFound(new { error = "world-not-found" })));

        Post("/worlds/load-psc1", (key, json) => store.Load(key, Wire.Revision(json, "revision"),
            () => Psc1Loader.Load(Wire.String(json, "path"), Wire.OptionalString(json, "sha256"), store.MaxBytes)));
        Post("/worlds/load-pseg", (key, json) => store.Load(key, Wire.Revision(json, "revision"),
            () => PsegLoader.Load(Wire.String(json, "segmentDir"), Wire.Worksets(json.GetProperty("worksets")),
                Wire.Optional(json, "placementMatrix")?.EnumerateArray().Select(x => x.GetDouble()).ToArray(), store.MaxBytes)));
        Post("/worlds/delta", (key, json) => store.ApplyDelta(key, Wire.Revision(json, "newRevision"),
            Wire.Optional(json, "uncertain")?.GetBoolean() ?? false,
            Wire.Optional(json, "removedElementIds")?.EnumerateArray().Select(Wire.IdText).ToArray() ?? [],
            Wire.Optional(json, "upsertedElements")?.EnumerateArray().Select(Wire.Element).ToArray() ?? []));
        Post("/query/sweep", (key, json) => EngineRouter.Sweep(store.Get(key), Wire.Points(json, "polyline", 2),
            Wire.Profile(json), Wire.Limit(json, "maxWitnesses", 8, 100)));
        Post("/query/probe", (key, json) => EngineRouter.Probe(store.Get(key), Wire.Points(json, "points", 1),
            Wire.Length(Wire.Optional(json, "maxDistanceFt")?.GetDouble() ?? 200, false)));
        Post("/route/solve", (key, json) => EngineRouter.Solve(store, store.Get(key),
            Wire.Bounds(json.GetProperty("corridor")), Wire.Point(json.GetProperty("from")), Wire.Point(json.GetProperty("to")),
            Wire.Profile(json), Wire.Limit(json, "maxOptions", 3, 8)));
        Post("/route/steer", (key, json) => {
            // Losing or replacing a world also loses every token that was bound to it.
            ResidentWorld world;
            try { world = store.Get(key); }
            catch (EngineException ex) when (ex.StatusCode == 404) { throw new EngineException(409, "stale"); }
            return EngineRouter.Steer(store, world, Wire.String(json, "steerToken"), Wire.Point(json.GetProperty("waypoint")));
        });

        await app.StartAsync();
        Console.WriteLine(JsonSerializer.Serialize(new { ready = true, url = app.Urls.Single(), pid = Environment.ProcessId }));
        await app.WaitForShutdownAsync();

        void Post(string route, Func<string, JsonElement, object> run) => app.MapPost(route, async (HttpContext context) => {
            if (!context.Request.HasJsonContentType()) return Results.Json(new { error = "expected-json" }, statusCode: 415);
            try {
                using var body = await JsonDocument.ParseAsync(context.Request.Body, cancellationToken: context.RequestAborted);
                var json = body.RootElement;
                var key = Wire.String(json, "worldKey");
                if (key.Length > 512 || key.Contains('/')) throw new ArgumentException("Invalid worldKey.");
                return Results.Json(store.Access(() => run(key, json)));
            } catch (EngineException ex) {
                return Results.Json(new { error = ex.Message }, statusCode: ex.StatusCode);
            } catch (Exception ex) when (ex is FileNotFoundException or DirectoryNotFoundException) {
                return Results.Json(new { error = "artifact-not-found" }, statusCode: 404);
            } catch (Exception ex) when (ex is JsonException or KeyNotFoundException or InvalidOperationException or ArgumentException
                or IOException or FormatException or OverflowException or UnauthorizedAccessException or InvalidDataException) {
                return Results.Json(new { error = "invalid-input", detail = ex.Message }, statusCode: 400);
            }
        });
    }
}

internal static class Wire {
    internal static JsonElement? Optional(JsonElement json, string key) =>
        json.TryGetProperty(key, out var value) && value.ValueKind != JsonValueKind.Null ? value : null;

    internal static string? OptionalString(JsonElement json, string key) => Optional(json, key)?.GetString();

    internal static string String(JsonElement json, string key) =>
        OptionalString(json, key) is { Length: > 0 } text ? text : throw new ArgumentException($"Missing {key}.");

    internal static long Revision(JsonElement json, string key) => json.GetProperty(key).GetInt64() is >= 0 and var value
        ? value : throw new ArgumentException($"Invalid {key}.");

    internal static string Worksets(JsonElement json) => json.ValueKind == JsonValueKind.String
        ? json.GetString()!
        : string.Join(",", json.EnumerateArray().Select(item => item.GetInt32()).Distinct().Order());

    internal static Point[] Points(JsonElement json, string key, int min) {
        var list = json.GetProperty(key);
        if (list.GetArrayLength() < min || list.GetArrayLength() > 4096) throw new ArgumentException($"Invalid {key} length.");
        return list.EnumerateArray().Select(Point).ToArray();
    }

    internal static Point Point(JsonElement json) => json.ValueKind switch {
        JsonValueKind.Array when json.GetArrayLength() == 3 =>
            new Point(Coordinate(json[0]), Coordinate(json[1]), Coordinate(json[2])),
        JsonValueKind.Object =>
            new Point(Coordinate(json.GetProperty("x")), Coordinate(json.GetProperty("y")), Coordinate(json.GetProperty("z"))),
        _ => throw new ArgumentException("Expected an XYZ triple.")
    };

    internal static Aabb Bounds(JsonElement json) {
        var bounds = json.ValueKind switch {
            JsonValueKind.Array when json.GetArrayLength() == 6 => new Aabb(Coordinate(json[0]), Coordinate(json[1]),
                Coordinate(json[2]), Coordinate(json[3]), Coordinate(json[4]), Coordinate(json[5])),
            JsonValueKind.Object => new Aabb(Coordinate(json.GetProperty("minX")), Coordinate(json.GetProperty("minY")),
                Coordinate(json.GetProperty("minZ")), Coordinate(json.GetProperty("maxX")), Coordinate(json.GetProperty("maxY")),
                Coordinate(json.GetProperty("maxZ"))),
            _ => throw new ArgumentException("Expected six bounds coordinates.")
        };
        if (!bounds.IsValid) throw new ArgumentException("Expected ordered bounds.");
        return bounds;
    }

    internal static Profile Profile(JsonElement json) => new(
        Length(json.GetProperty("widthFt").GetDouble(), true), Length(json.GetProperty("heightFt").GetDouble(), true),
        Length(json.GetProperty("clearanceFt").GetDouble(), false));

    internal static double Length(double number, bool positive) => double.IsFinite(number) && number is >= 0 and <= 1e7
        && (!positive || number > 0) ? number : throw new ArgumentException("Invalid length.");

    internal static int Limit(JsonElement json, string key, int fallback, int maximum) =>
        (Optional(json, key)?.GetInt32() ?? fallback) is var n && n > 0 && n <= maximum
            ? n : throw new ArgumentException($"Invalid {key}.");

    internal static string PlacedKey(string? document, string? placement, string subject) =>
        $"{document?.Length ?? 0}:{document}{placement?.Length ?? 0}:{placement}{subject}";

    internal static string IdText(JsonElement id) => Convert.ToString(Id(id), CultureInfo.InvariantCulture)!;

    internal static ElementGeometry Element(JsonElement element) {
        var id = Id(element.GetProperty("elementId"));
        var document = OptionalString(element, "documentKey");
        var placement = OptionalString(element, "linkInstanceUniqueId");
        var unique = OptionalString(element, "uniqueId");
        var idText = Convert.ToString(id, CultureInfo.InvariantCulture)!;
        var key = OptionalString(element, "elementKey") ?? (document is null && placement is null ? idText
            : PlacedKey(document, placement, unique ?? idText));
        var triangles = element.GetProperty("triangles").EnumerateArray().Select(Triangle).ToArray();
        if (triangles.Length == 0) throw new ArgumentException("An upsert must carry triangles.");
        var bounds = Optional(element, "bounds") is { } b ? Bounds(b) : (Aabb?)null;
        return new ElementGeometry(key, id, OptionalString(element, "category") ?? "", triangles, bounds, unique, document, placement);
    }

    private static Tri Triangle(JsonElement json) => json.ValueKind switch {
        JsonValueKind.Array when json.GetArrayLength() == 9 => new Tri(Vertex(json, 0), Vertex(json, 3), Vertex(json, 6)),
        JsonValueKind.Array when json.GetArrayLength() == 3 => new Tri(Point(json[0]).ToVertex(), Point(json[1]).ToVertex(), Point(json[2]).ToVertex()),
        JsonValueKind.Object => new Tri(Point(json.GetProperty("a")).ToVertex(),
            Point(json.GetProperty("b")).ToVertex(), Point(json.GetProperty("c")).ToVertex()),
        _ => throw new ArgumentException("Expected a triangle.")
    };

    private static Vector3 Vertex(JsonElement json, int i) =>
        new((float)Coordinate(json[i]), (float)Coordinate(json[i + 1]), (float)Coordinate(json[i + 2]));

    private static object Id(JsonElement id) => id.ValueKind switch {
        JsonValueKind.Number => id.GetInt64(),
        JsonValueKind.String when id.GetString() is { Length: > 0 } text => text,
        _ => throw new ArgumentException("Invalid element ID.")
    };

    private static double Coordinate(JsonElement json) => json.GetDouble() is >= -1e7 and <= 1e7 and var value
        ? value : throw new ArgumentException("Invalid coordinate.");
}
