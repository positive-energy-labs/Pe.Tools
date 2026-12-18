namespace Lab.Engine;

/// <summary>
///     Boundary 2's engineering rules: the forkable values a designer or agent edits. In Boundary 2 they are C#
///     constants, so every edit is a compile (the edit-cycle benchmark rewrites AutoJoinGapIn in this file).
///     Boundaries 1 and 3 hold the same values in lab/language-boundaries/ts/rules.ts.
/// </summary>
public static class Rules {
    public const double AutoJoinGapIn = 3;
    /// <summary>The same rule as a method body: the shape .NET hot reload can patch in a running process.</summary>
    public static double LiveGap() => 3;
    public const double OpposedCos = 0.9;
    public const double CandidateBoxIn = 36;
    public const double FittingCDefault = 0.3;
    public static readonly IReadOnlyDictionary<string, double> FittingC = new Dictionary<string, double> {
        ["Transition"] = 0.15,
        ["Elbow"] = 0.25,
        ["Tee"] = 0.6,
    };
    /// <summary>Unrated pass-through equipment (a filter chassis with no stated drop): an assumed range, in-wg.</summary>
    public static readonly double[] ComponentDropBoundsInWg = [0.10, 0.50];
    /// <summary>FC-4 (Mortex MSVT18, 1.5 t) carries no fan flow in the capture: 400 cfm/t nominal +/- 100 cfm, assumed.</summary>
    public static readonly double[] FlowBoundsCfm = [500, 700];
}
