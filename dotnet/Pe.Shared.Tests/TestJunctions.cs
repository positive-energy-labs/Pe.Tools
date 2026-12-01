/// <summary>A Windows directory junction for tests of link handling (<c>mklink /J</c>; no elevation needed).</summary>
internal static class TestJunctions {
    public static void Create(string path, string target) {
        using var junction = System.Diagnostics.Process.Start(new System.Diagnostics.ProcessStartInfo {
            FileName = "cmd.exe", Arguments = $"/d /c mklink /J \"{path}\" \"{target}\"",
            UseShellExecute = false, CreateNoWindow = true
        })!;
        junction.WaitForExit();
        Assert.That(junction.ExitCode, Is.Zero);
    }
}
