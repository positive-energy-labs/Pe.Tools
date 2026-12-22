public static class ProfilerSettings
{
    public static int MaxElements, BudgetSeconds, Samples;
    public static int CensusBudgetSeconds, CensusFirstTouchSample, CensusChunk, CensusCategoryWalk,
        CensusOrientationSample, CensusObbSample, CensusFidelitySample, CensusSeed;

    public static void FromInput(Func<string, int, int> arg)
    {
        MaxElements = arg("maxElements", 10000);
        BudgetSeconds = arg("budgetSeconds", 45);
        Samples = arg("samples", 5);
        CensusBudgetSeconds = arg("censusBudgetSeconds", 180);
        CensusFirstTouchSample = arg("firstTouchSample", 1000);
        CensusChunk = arg("chunk", 250);
        CensusCategoryWalk = arg("categoryWalk", 5000);
        CensusOrientationSample = arg("orientationSample", 2000);
        CensusObbSample = arg("obbSample", 200);
        CensusFidelitySample = arg("fidelitySample", 500);
        CensusSeed = arg("seed", 20261027);
    }

    public static int MaxScanIds = 1000000;
    public static int MaxViewOwnedElements = 500000;
    public static int MaxClosureElements = 100000;
    public static int Trials = 3;
    public static string[] SurvivorUniqueIds = new string[0];
    public static string[] ViewUniqueIds = new string[0];
    public static bool EnableExperiments = false;
    public static bool EnableViewOpenProbe = false;
    public static string CopyAcknowledgement = "";
    public static string ExpectedCopyPath = "";
    public static string OriginalPath = "";
    public static ProfilerCandidate[] Candidates = new ProfilerCandidate[0];
    public static string VariantPath = "";
}

public sealed class ProfilerCandidate
{
    public string Name { get; set; }
    public string[] UniqueIds { get; set; }
}
