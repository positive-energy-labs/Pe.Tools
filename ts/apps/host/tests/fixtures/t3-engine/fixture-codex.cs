using System;
using System.Diagnostics;
using System.Threading.Tasks;

class FixtureCodex {
    static int Main(string[] args) {
        if (args.Length > 0 && args[0] == "--version") {
            Console.WriteLine("codex-cli 0.159.0");
            return 0;
        }
        int output = Array.IndexOf(args, "--output-last-message");
        if (args.Length > 0 && args[0] == "exec" && output >= 0 && output + 1 < args.Length) {
            Console.In.ReadToEnd();
            var root = Environment.GetEnvironmentVariable("PE_TEST_CODEX_ROOT");
            if (root != null && System.IO.File.Exists(System.IO.Path.Combine(root, "title-fixture-failure"))) {
                Console.Error.WriteLine("Fixture could not generate a title.");
                return 1;
            }
            System.IO.File.WriteAllText(args[output + 1], "{\"title\":\"Duct sizing summary\"}");
            return 0;
        }
        if (Array.IndexOf(args, "mcp") >= 0 && Array.IndexOf(args, "--json") >= 0) {
            Console.WriteLine("[]");
            return 0;
        }
        if (args.Length == 0 || args[0] != "app-server") return 0;
        var info = new ProcessStartInfo {
            FileName = Environment.GetEnvironmentVariable("PE_TEST_CODEX_NODE"),
            Arguments = "\"" + Environment.GetEnvironmentVariable("PE_TEST_CODEX_SCRIPT") + "\"",
            UseShellExecute = false,
            CreateNoWindow = true,
            RedirectStandardInput = true,
            RedirectStandardOutput = true,
            RedirectStandardError = true
        };
        info.EnvironmentVariables["PE_TEST_CODEX_ARGV"] = String.Join(" ", args);
        using (var process = Process.Start(info)) {
            Task.Run(() => {
                string line;
                while ((line = Console.ReadLine()) != null) {
                    process.StandardInput.WriteLine(line);
                    process.StandardInput.Flush();
                }
                process.StandardInput.Close();
            });
            process.OutputDataReceived += (sender, eventArgs) => {
                if (eventArgs.Data != null) Console.WriteLine(eventArgs.Data);
            };
            process.ErrorDataReceived += (sender, eventArgs) => {
                if (eventArgs.Data != null) Console.Error.WriteLine(eventArgs.Data);
            };
            process.BeginOutputReadLine();
            process.BeginErrorReadLine();
            process.WaitForExit();
            return process.ExitCode;
        }
    }
}
