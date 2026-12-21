namespace Pe.Shared.RevitData.Ducts;

public static class DuctSystemHarm {
    public static string? Of(DuctSystem before, DuctSystem after) {
        var harms = new List<string>();
        if (before.IsWellConnected == true && after.IsWellConnected == false) harms.Add("not well connected");
        var dead = after.Sections.Where(Zero).Select(s => s.Number).ToList();
        if (dead.Count > before.Sections.Count(Zero))
            harms.Add($"0 cfm section {string.Join(", ", dead)}");
        return harms.Count == 0 ? null : $"would leave {after.Name} with no way for its air: {string.Join("; ", harms)}";
    }

    private static bool Zero(DuctSection s) => s.FlowCfm is { } q && q <= 0;
}
