using System;
using System.Diagnostics;
using System.Text.RegularExpressions;
using System.Threading.Tasks;

class FixtureCodex {
    static int Main(string[] args) {
        var stamp = System.Reflection.Assembly.GetExecutingAssembly().Location + ".fixture-version";
        var version = System.IO.File.Exists(stamp) ? System.IO.File.ReadAllText(stamp).Trim() : "0.159.0";
        if (args.Length == 1 && args[0] == "--probe-sleeper") {
            System.Threading.Thread.Sleep(10000);
            return 0;
        }
        if (args.Length >= 2 && args[0] == "auth" && args[1] == "status") {
            Console.WriteLine("{\"loggedIn\":false,\"authMethod\":\"none\"}");
            return 0;
        }
        if (args.Length > 0 && args[0] == "--version") {
            if (version == "fail") return 2;
            if (version == "exit-with-child") {
                using (var child = Process.Start(new ProcessStartInfo {
                    FileName = System.Reflection.Assembly.GetExecutingAssembly().Location,
                    Arguments = "--probe-sleeper",
                    UseShellExecute = false,
                    RedirectStandardError = true
                })) {
                    System.IO.File.WriteAllText(stamp + ".pid",
                        Process.GetCurrentProcess().Id + "," + child.Id);
                }
                return 0;
            }
            if (version == "hang") {
                System.IO.File.WriteAllText(stamp + ".pid", Process.GetCurrentProcess().Id.ToString());
                System.Threading.Thread.Sleep(30000);
            }
            Console.WriteLine("codex-cli " + version);
            return 0;
        }
        if (Array.IndexOf(args, "--input-format") >= 0 || Array.IndexOf(args, "--output-format") >= 0) {
            string line;
            while ((line = Console.ReadLine()) != null) {
                var id = Regex.Match(line, "\"request_id\"\\s*:\\s*\"([^\"]+)\"");
                if (!id.Success) continue;
                Console.WriteLine("{\"type\":\"control_response\",\"response\":{\"subtype\":\"success\",\"request_id\":\""
                    + id.Groups[1].Value + "\",\"response\":{\"account\":{\"tokenSource\":\"none\",\"apiKeySource\":\"none\",\"apiProvider\":\"firstParty\"},\"commands\":[],\"models\":[],\"output_style\":\"default\",\"available_output_styles\":[]}}}");
                Console.Out.Flush();
            }
            return 0;
        }
        int output = Array.IndexOf(args, "--output-last-message");
        if (args.Length > 0 && args[0] == "exec" && output >= 0 && output + 1 < args.Length) {
            Console.In.ReadToEnd();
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
        info.EnvironmentVariables["PE_TEST_CODEX_VERSION"] = version;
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
