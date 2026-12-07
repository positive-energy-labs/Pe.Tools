using System.Text.RegularExpressions;
using System.Diagnostics;
using System.Net;
using System.Net.Sockets;
using System.Reflection;
using System.Runtime.Loader;
using System.Text.Json;
using Pe.App.Host;
using Pe.Revit.Loader;
using Pe.Revit.ServiceClient;
using Pe.Shared.HostContracts.Transport;
using Pe.Shared.Product;

// Every shell configures its runtime once; this test assembly is one process, so it does the same,
// once, under a temp owner. Library paths (GlobalStorage, ModuleStorage, scratch) resolve under it.
[SetUpFixture]
public sealed class TestRuntime {
    public static readonly string Checkout = Path.Combine(Path.GetTempPath(), "pe-shared-tests-" + Guid.NewGuid().ToString("N"));

    [OneTimeSetUp]
    public void Configure() => ProductRuntimeLayout.Configure(ProductLane.Dev, Checkout);
}

namespace Pe.Revit.Tests {
    [TestFixture]
    public sealed class RuntimeOwnershipTests {
        private static readonly string ProductName = ProductIdentity.ProductName;
        private static readonly string VendorName = ProductIdentity.VendorName;

        private static IEnumerable<TestCaseData> StateRootRows() {
            using var fixture = JsonDocument.Parse(File.ReadAllText(Path.Combine(AppContext.BaseDirectory, "runtime-ownership.fixture.json")));
            foreach (var row in fixture.RootElement.GetProperty("stateRoots").EnumerateArray())
                yield return new TestCaseData(
                    row.GetProperty("lane").GetString() == "dev" ? ProductLane.Dev : ProductLane.Installed,
                    row.GetProperty("ownerRoot").GetString(),
                    row.GetProperty("productHome").GetString(),
                    row.TryGetProperty("sharedRoot", out var shared) ? shared.GetString() : null,
                    row.TryGetProperty("userRoot", out var user) ? user.GetString() : null,
                    row.TryGetProperty("stateRoot", out var root) ? root.GetString() : null,
                    row.TryGetProperty("error", out var error) ? error.GetString() : null
                ).SetName("StateRoot: " + row.GetProperty("name").GetString());
        }

        // The same table TS stateRoot and PowerShell Resolve-ProductRuntimeRoot assert: the languages cannot drift.
        [TestCaseSource(nameof(StateRootRows)), NonParallelizable]
        public void State_root_matches_the_shared_fixture(ProductLane lane, string owner, string? home, string? shared, string? user, string? expected, string? error) {
            var previous = Environment.GetEnvironmentVariable(ProductPathNames.SharedRootVariable);
            Environment.SetEnvironmentVariable(ProductPathNames.SharedRootVariable, shared);
            try {
                // A fixture user root is not this machine's Documents: only the pure resolver can take it.
                if (error is not null)
                {
                    Assert.That(() => ProductPathing.StateRoot(lane, owner, home, shared, user), Throws.ArgumentException.With.Message.Contains(error));
                    if (user is null) Assert.That(() => ProductRuntimeLayout.For(lane, owner, home), Throws.ArgumentException.With.Message.Contains(error));
                }
                else {
                    Assert.That(ProductPathing.StateRoot(lane, owner, home, shared, user), Is.EqualTo(expected));
                    if (user is null) Assert.That(ProductRuntimeLayout.For(lane, owner, home).RootPath, Is.EqualTo(expected));
                }
            } finally { Environment.SetEnvironmentVariable(ProductPathNames.SharedRootVariable, previous); }
        }

        // The fixture holds the rows by value, so a section a resolver stopped reading fails here, not silently.
        private static IEnumerable<TestCaseData> Rows(string section, int atLeast) {
            var rows = JsonDocument.Parse(File.ReadAllText(Path.Combine(AppContext.BaseDirectory, "runtime-ownership.fixture.json")))
                .RootElement.GetProperty(section).EnumerateArray().ToList();
            if (rows.Count < atLeast) throw new InvalidOperationException($"Fixture section '{section}' holds {rows.Count} rows; expected at least {atLeast}.");
            return rows.Select(row => new TestCaseData(row).SetName($"{section}: {row.GetProperty("name").GetString()}"));
        }

        private static IEnumerable<TestCaseData> HomeRows() => Rows("homes", 5);
        private static IEnumerable<TestCaseData> StateTreeRows() => Rows("stateTree", 3);

        // The same table TS codes to. Every disk fact is injected, so no row reads this machine's drives.
        // No home reads a marker (ADR 0064); the project home is AcceptProjectHome over the row's entries.
        [TestCaseSource(nameof(HomeRows))]
        public void Homes_match_the_shared_fixture(JsonElement row) {
            var documents = Environment.GetFolderPath(Environment.SpecialFolder.MyDocuments);
            string? Text(string name) => row.GetProperty(name).GetString()?.Replace("%DOCUMENTS%", documents);
            string[] Texts(JsonElement list) => list.EnumerateArray().Select(item => item.GetString()!.Replace("%DOCUMENTS%", documents)).ToArray();
            var existing = Texts(row.GetProperty("existing"));
            var files = Texts(row.GetProperty("files"));
            var linkTargets = row.GetProperty("links").EnumerateObject().ToDictionary(link => link.Name, link => link.Value.GetString()!);
            var links = linkTargets.Keys.ToHashSet(StringComparer.OrdinalIgnoreCase);
            // The TS twin (factsOf) reads the same columns the same way: a folder above a listed one exists too.
            HomeEntry EntryOf(string path) =>
                links.Contains(path) ? HomeEntry.Link
                : files.Contains(path) ? HomeEntry.File
                : existing.Any(folder => folder == path || folder.StartsWith(path + "\\", StringComparison.Ordinal)) ? HomeEntry.Directory
                : HomeEntry.Missing;
            // A real path replaces a link prefix with its target, and exists only when that target does.
            string? RealOf(string folder) {
                var link = linkTargets.Keys.FirstOrDefault(path => folder == path || folder.StartsWith(path + "\\", StringComparison.Ordinal));
                var at = link is null ? folder : linkTargets[link] + folder.Substring(link.Length);
                return EntryOf(at) == HomeEntry.Directory ? at : null;
            }

            var homes = ProductPathing.Homes(
                row.GetProperty("productHome").GetString(), row.GetProperty("sharedRoot").GetString(),
                directory => existing.Contains(directory),
                EntryOf,
                RealOf,
                row.GetProperty("pointer").GetString());
            var refusal = ProductPathing.AcceptProjectHome(row.GetProperty("pointer").GetString(), homes.Firm, EntryOf, RealOf).Refusal;

            Assert.Multiple(() => {
                Assert.That(homes.User, Is.EqualTo(Text("user")), "user");
                Assert.That(homes.Project, Is.EqualTo(Text("project")), "project");
                Assert.That(Kebab(refusal), Is.EqualTo(Text("refusal")), "refusal");
                Assert.That(homes.Firm, Is.EqualTo(Text("firm")), "firm");
                Assert.That(homes.SharedDriveRoot, Is.EqualTo(Text("sharedDriveRoot")), "sharedDriveRoot");
                Assert.That(homes.List, Is.EqualTo(Texts(row.GetProperty("homes"))), "homes");
                Assert.That(homes.FirmSettingsDir, Is.EqualTo(Text("firmSettings")), "firmSettings");
                Assert.That(homes.FirmPreferencesPath, Is.EqualTo(Text("firmPreferences")), "firmPreferences");
                Assert.That(homes.FirmKeysPath, Is.EqualTo(Text("firmKeys")), "firmKeys");
            });
        }

        // D10 on a real disk: the configured firm path is a junction to the project's Pe.Tools folder. Spelling differs,
        // identity does not, so the project tier is refused and the firm keeps its home.
        [Test]
        public void A_firm_junction_to_a_project_home_is_not_also_the_project_home() {
            if (!OperatingSystem.IsWindows()) Assert.Ignore("Windows junctions");
            var root = Directory.CreateDirectory(Path.Combine(Path.GetTempPath(), "pe-firm-alias-" + Guid.NewGuid().ToString("N"))).FullName;
            var child = Directory.CreateDirectory(Path.Combine(root, "Projects", "Mixed Case", ProductName)).FullName;
            var firm = Path.Combine(Directory.CreateDirectory(Path.Combine(root, "Standards")).FullName, ProductName);
            TestJunctions.Create(firm, child);
            try {
                var homes = ProductPathing.Homes(Path.Combine(root, "User"), firm, Directory.Exists,
                    ProductPathing.EntryAt, ProductPathing.RealDirectory, "Projects/Mixed Case");
                var accepted = ProductPathing.AcceptProjectHome("Projects/Mixed Case", firm, ProductPathing.EntryAt, ProductPathing.RealDirectory);
                Assert.Multiple(() => {
                    Assert.That(homes.Firm, Is.EqualTo(firm));
                    Assert.That(homes.Project, Is.Null);
                    Assert.That(accepted.Refusal, Is.EqualTo(ProjectHomeRefusal.FirmAlias));
                });
            } finally {
                Directory.Delete(firm);
                Directory.Delete(root, true);
            }
        }

        // D12 on a real disk: the firm is a junction to one project's Pe.Tools; a sibling whose name only case-folds the
        // same (`İ` vs `i` + U+0307) is another directory, so it binds. Final paths compare exactly, never case-folded.
        [Test]
        public void A_distinct_project_that_case_folds_like_the_firm_target_still_binds() {
            if (!OperatingSystem.IsWindows()) Assert.Ignore("Windows junctions");
            var root = Directory.CreateDirectory(Path.Combine(Path.GetTempPath(), "pe-firm-fold-" + Guid.NewGuid().ToString("N"))).FullName;
            var first = Directory.CreateDirectory(Path.Combine(root, "Projects", "Jobİ", ProductName)).FullName;
            var second = Directory.CreateDirectory(Path.Combine(root, "Projects", "Jobi̇", ProductName)).FullName;
            var firm = Path.Combine(Directory.CreateDirectory(Path.Combine(root, "Standards")).FullName, ProductName);
            TestJunctions.Create(firm, first);
            try {
                var accepted = ProductPathing.AcceptProjectHome("Projects/Jobi̇", firm, ProductPathing.EntryAt, ProductPathing.RealDirectory);
                var alias = ProductPathing.AcceptProjectHome("Projects/Jobİ", firm, ProductPathing.EntryAt, ProductPathing.RealDirectory);
                Assert.Multiple(() => {
                    Assert.That(accepted.Refusal, Is.Null);
                    Assert.That(accepted.Root, Is.EqualTo(second));
                    Assert.That(alias.Refusal, Is.EqualTo(ProjectHomeRefusal.FirmAlias));
                });
            } finally {
                Directory.Delete(firm);
                Directory.Delete(root, true);
            }
        }

        // D13: the child resolves but the firm lookup fails. The fallback compares the two configured spellings; comparing
        // the child's `\\?\` final path with the configured firm path accepted the firm folder as a project.
        [Test]
        public void An_unresolvable_firm_still_refuses_a_pointer_that_spells_the_firm_home() {
            var root = Directory.CreateDirectory(Path.Combine(Path.GetTempPath(), "pe-firm-mixed-" + Guid.NewGuid().ToString("N"))).FullName;
            var firm = Directory.CreateDirectory(Path.Combine(root, "Software", ProductName)).FullName;
            var asked = 0;
            string? Real(string path) => string.Equals(path, firm, StringComparison.OrdinalIgnoreCase) && asked++ > 0
                ? null
                : ProductPathing.RealDirectory(path);
            try {
                var accepted = ProductPathing.AcceptProjectHome("Software", firm, ProductPathing.EntryAt, Real);
                Assert.That(accepted.Refusal, Is.EqualTo(ProjectHomeRefusal.FirmAlias));
            } finally {
                Directory.Delete(root, true);
            }
        }

        private static string? Kebab(ProjectHomeRefusal? refusal) =>
            refusal is null ? null : Regex.Replace(refusal.Value.ToString(), "(?<=[a-z])(?=[A-Z])", "-").ToLowerInvariant();

        // Freeze shape 7: every homes folder sits under <state root>\state, the one folder an MSI upgrade keeps.
        // Mutant, run red once: hang Runs off the state root's parent (`RunsPath` from `this.RootPath` to
        // `Path.GetDirectoryName(this.RootPath)`) fails `run` and `podlessRuns` on every row.
        [TestCaseSource(nameof(StateTreeRows))]
        public void State_tree_matches_the_shared_fixture(JsonElement row) {
            string Text(string name) => row.GetProperty(name).GetString()!;
            var state = new ProductRuntimeLayout(ProductLane.Dev, Text("stateRoot"), Text("stateRoot")).State;
            Assert.Multiple(() => {
                Assert.That(state.WorkPath, Is.EqualTo(Text("work")), "work");
                Assert.That(state.PageStatePath(Text("pageSlug")), Is.EqualTo(Text("pageState")), "pageState");
                Assert.That(state.RunPath(Text("podId"), Text("runId")), Is.EqualTo(Text("run")), "run");
                Assert.That(state.PodlessRunsPath, Is.EqualTo(Text("podlessRuns")), "podlessRuns");
                Assert.That(state.RunPath(null, Text("runId")), Is.EqualTo(Path.Combine(Text("podlessRuns"), Text("runId"))), "pod-less run");
                Assert.That(state.BlobPath(Text("blobSha256")), Is.EqualTo(Text("blob")), "blob");
                Assert.That(state.T3Path, Is.EqualTo(Text("t3")), "t3");
                Assert.That(state.AgentPath, Is.EqualTo(Text("agent")), "agent");
                Assert.That(state.HomesConfigPath, Is.EqualTo(Text("homesConfig")), "homesConfig");
            });
        }

        // An id becomes exactly one folder under Runs, and the pod-less segment cannot be claimed by a pod.
        [TestCase(@"C:\Users\Alice\Pe.Tools\Pods\office")]
        [TestCase("../escape")]
        [TestCase("a/b")]
        [TestCase("_no-pod")]
        [TestCase("_modules")]
        [TestCase("")]
        public void A_run_path_refuses_a_pod_id_that_is_not_one_folder_name(string podId) =>
            Assert.That(() => ProductRuntimeLayout.Current.State.RunPath(podId, "run"), Throws.ArgumentException);

        // Upgrade safety: an installed user's existing state must be found byte-for-byte where v0.7.30 put it.
        // Frozen from `git show v0.7.30:dotnet/Pe.Shared.Product/ProductPathing.cs` (ResolveRuntimeRoot(null))
        // and ProductRuntimeLayout.ForCurrentUser(); the SDK install root is what Pe.App now receives.
        [Test]
        public void Installed_paths_are_byte_identical_to_v0_7_30() {
            var v0730 = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), VendorName, ProductName);
            var now = ProductRuntimeLayout.For(ProductLane.Installed, InstalledProduct.AppBaseFor(ProductName, VendorName), null);
            var expected = new Dictionary<string, string> {
                ["root"] = v0730,
                ["state"] = Path.Combine(v0730, "state"),
                ["global"] = Path.Combine(v0730, "state", "Global"),
                ["aps-auth"] = Path.Combine(v0730, "state", "aps-auth"),
                ["aps tokens"] = Path.Combine(v0730, "state", "aps-auth", "tokens.json"),
                ["aps credentials"] = Path.Combine(v0730, "state", "aps-auth", "credentials.json"),
                ["module AutoTag"] = Path.Combine(v0730, "state", "AutoTag"),
                ["module placement"] = Path.Combine(v0730, "state", "placement"),
                ["logs"] = Path.Combine(v0730, "logs"),
                ["host log"] = Path.Combine(v0730, "logs", "host.log.txt"),
                ["revit log"] = Path.Combine(v0730, "logs", "revit.log.txt"),
                ["cache"] = Path.Combine(v0730, "cache"),
                ["cache space-scenes"] = Path.Combine(v0730, "cache", "space-scenes"),
                ["cache linked geometry"] = Path.Combine(v0730, "cache", "space-linked-geometry"),
                ["scratch"] = Path.Combine(v0730, "scratch"),
                ["service files"] = Path.Combine(v0730, "state", "service", "host.json")
            };
            var actual = new Dictionary<string, string> {
                ["root"] = now.RootPath,
                ["state"] = now.State.RootPath,
                ["global"] = now.State.GlobalStatePath,
                ["aps-auth"] = now.State.ApsAuthStatePath,
                ["aps tokens"] = now.State.ApsTokenStorePath,
                ["aps credentials"] = now.State.ApsCredentialsPath,
                ["module AutoTag"] = now.State.ResolveModuleStatePath("AutoTag"),
                ["module placement"] = now.State.ResolveModuleStatePath("placement"),
                ["logs"] = now.Logs.RootPath,
                ["host log"] = now.Logs.HostLogPath,
                ["revit log"] = now.Logs.RevitAppLogPath,
                ["cache"] = now.Cache.RootPath,
                ["cache space-scenes"] = now.Cache.ResolveModuleCachePath("space-scenes"),
                ["cache linked geometry"] = now.Cache.ResolveModuleCachePath("space-linked-geometry"),
                ["scratch"] = now.ScratchPath,
                ["service files"] = PeServiceDiscovery.ServiceFilePath(now.RootPath, HostEndpoint.ResolveServiceName(now))
            };
            foreach (var (name, path) in expected)
                Assert.That(Encoding(actual[name]), Is.EqualTo(Encoding(path)), name);
        }

        private static string Encoding(string path) => Convert.ToHexString(System.Text.Encoding.UTF8.GetBytes(path));

        // F1: env LOCALAPPDATA spelled differently from the shell folder must not move installed state.
        [Test, NonParallelizable]
        public void Sdk_install_root_wins_over_a_differently_spelled_LOCALAPPDATA() {
            var previous = Environment.GetEnvironmentVariable("LOCALAPPDATA");
            var sdkRoot = @"C:\Users\ALICE~1\AppData\Local\Positive Energy\Pe.Tools";
            try {
                Environment.SetEnvironmentVariable("LOCALAPPDATA", @"D:\Redirected\alice\AppData\Local");
                var (lane, root) = TsHostLauncher.Owner("installed", sdkRoot, null);
                var runtime = ProductRuntimeLayout.For(lane, root, null);
                Assert.That(runtime.RootPath, Is.EqualTo(sdkRoot));
                Assert.That(runtime.State.ApsTokenStorePath, Is.EqualTo(sdkRoot + @"\state\aps-auth\tokens.json"));
            } finally {
                Environment.SetEnvironmentVariable("LOCALAPPDATA", previous);
            }
        }

        // Census R3: an authored PeScripts.csproj imports $(LOCALAPPDATA), which MSBuild reads from the environment
        // variable, so bootstrap writes the props file under that variable, not under the known folder. Mutant,
        // run red once: resolve from the known folder alone (drop the environment read in `MachinePropsPath`)
        // fails the first two asserts.
        [Test, NonParallelizable]
        public void The_machine_props_file_is_written_where_the_import_reads_it() {
            var previous = Environment.GetEnvironmentVariable("LOCALAPPDATA");
            var known = Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData);
            var redirected = Path.Combine(Path.GetTempPath(), $"pe-redirected-{Guid.NewGuid():N}");
            try {
                Environment.SetEnvironmentVariable("LOCALAPPDATA", redirected);
                Assert.That(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), Is.EqualTo(known), "the known folder ignores the variable");
                Assert.That(ProductPathing.MachinePropsPath, Does.StartWith(redirected + Path.DirectorySeparatorChar));
                // What MSBuild expands the import to is the file bootstrap writes.
                Assert.That(ProductPathing.MachinePropsImport.Replace("$(LOCALAPPDATA)", redirected), Is.EqualTo(ProductPathing.MachinePropsPath));
                // Without the variable the known folder stands in.
                Environment.SetEnvironmentVariable("LOCALAPPDATA", null);
                Assert.That(ProductPathing.MachinePropsPath, Is.EqualTo(Path.Combine(known, VendorName, "PeScripts.props")));
            } finally {
                Environment.SetEnvironmentVariable("LOCALAPPDATA", previous);
            }
        }

        [Test]
        public void Owner_comes_from_the_sdk_and_a_descriptorless_dev_payload_refuses() {
            Assert.That(TsHostLauncher.Owner("dev", null, @"C:\src\Pe.Tools"), Is.EqualTo((ProductLane.Dev, @"C:\src\Pe.Tools")));
            Assert.That(() => TsHostLauncher.Owner("dev", null, null),
                Throws.InvalidOperationException.With.Message.Contains("pe-revit session start --project Pe.App"));
            Assert.That(() => TsHostLauncher.Owner("installed", null, null), Throws.InvalidOperationException);
            Assert.That(() => TsHostLauncher.Owner("beta", @"C:\x", @"C:\x"), Throws.InvalidOperationException);
        }

        [Test]
        public void Dev_override_cannot_aim_at_installed_state_and_installed_refuses_an_override() {
            var installed = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), VendorName, ProductName);
            Assert.That(() => ProductRuntimeLayout.For(ProductLane.Dev, @"C:\src\Pe.Tools", installed),
                Throws.InvalidOperationException.With.Message.Contains("installed product state"));
            Assert.That(() => ProductRuntimeLayout.For(ProductLane.Dev, @"C:\src\Pe.Tools", Path.Combine(installed, "nested")),
                Throws.InvalidOperationException.With.Message.Contains("installed product state"));
            Assert.That(() => ProductRuntimeLayout.For(ProductLane.Installed, installed, @"D:\pe-home"),
                Throws.ArgumentException.With.Message.Contains(ProductPathNames.ProductHomeVariable));
        }

        [Test]
        public void The_runtime_is_configured_once_and_launcher_and_endpoint_share_it() {
            Assert.That(() => ProductRuntimeLayout.Configure(ProductLane.Dev, TestRuntime.Checkout),
                Throws.InvalidOperationException.With.Message.Contains("already configured"));
            Assert.That(TsHostLauncher.ServiceAppBase, Is.EqualTo(ProductRuntimeLayout.Current.RootPath));
            Assert.That(HostEndpoint.RuntimeServiceName, Is.EqualTo(HostEndpoint.SourceServiceName(TestRuntime.Checkout)));
        }

        [Test]
        public void The_active_checkout_watcher_owns_dev_host_launch() {
            var runtime = ProductRuntimeLayout.Current;
            var directory = Path.Combine(runtime.OwnerRoot, ".artifacts", "dev-tray");
            var receipt = Path.Combine(directory, "supervisor.json");
            Directory.CreateDirectory(directory);
            using var process = Process.GetCurrentProcess();
            var started = process.StartTime.ToUniversalTime();
            void WriteReceipt(string root, string? hostRoot, DateTime start) =>
                File.WriteAllText(receipt, JsonSerializer.Serialize(new {
                    schemaVersion = 1, sourceRoot = root, watchedHostRoot = hostRoot,
                    pid = process.Id, processStartUtc = start
                }));

            try {
                WriteReceipt(runtime.OwnerRoot, runtime.RootPath, started);
                Assert.That(TsHostLauncher.EnsureRunning().Message, Does.Contain("dev watcher is responsible"));
                WriteReceipt(runtime.OwnerRoot, null, started);
                Assert.That(TsHostLauncher.EnsureRunning().Message, Does.Contain("has no node_modules"), "A tray attached to an existing pair has no watcher.");
                WriteReceipt(runtime.OwnerRoot, directory, started);
                Assert.That(TsHostLauncher.EnsureRunning().Message, Does.Contain("has no node_modules"), "Another isolated home has a separate host.");
                WriteReceipt(directory, runtime.RootPath, started);
                Assert.That(TsHostLauncher.EnsureRunning().Message, Does.Contain("has no node_modules"), "Another checkout has a separate host.");
                WriteReceipt(runtime.OwnerRoot, runtime.RootPath, started.AddMinutes(-1));
                Assert.That(TsHostLauncher.EnsureRunning().Message, Does.Contain("has no node_modules"), "A reused PID is not the watcher.");
            } finally {
                File.Delete(receipt);
            }
        }

        [Test]
        [NonParallelizable]
        public async Task A_watched_dev_host_can_reconnect_on_a_new_port_despite_the_inherited_url() {
            var runtime = ProductRuntimeLayout.Current;
            Assert.That(runtime.RootPath, Is.EqualTo(ProductRuntimeLayout.For(ProductLane.Dev, TestRuntime.Checkout, null).RootPath));
            var name = HostEndpoint.ResolveServiceName(runtime);
            var directory = Path.Combine(runtime.OwnerRoot, ".artifacts", "dev-tray");
            var watcher = Path.Combine(directory, "supervisor.json");
            var service = PeServiceDiscovery.ServiceFilePath(runtime.RootPath, name);
            Directory.CreateDirectory(directory);
            Directory.CreateDirectory(Path.GetDirectoryName(service)!);
            using var process = Process.GetCurrentProcess();
            using var listener = new TcpListener(IPAddress.Loopback, 0);
            using var stop = new CancellationTokenSource(TimeSpan.FromSeconds(10));
            listener.Start();
            var port = ((IPEndPoint)listener.LocalEndpoint).Port;
            var previous = Environment.GetEnvironmentVariable(HostEndpoint.HostBaseUrlVariable);
            try {
                File.WriteAllText(watcher, JsonSerializer.Serialize(new {
                    schemaVersion = 1, sourceRoot = runtime.OwnerRoot, watchedHostRoot = runtime.RootPath,
                    pid = process.Id, processStartUtc = process.StartTime.ToUniversalTime()
                }));
                File.WriteAllText(service, JsonSerializer.Serialize(new {
                    schemaVersion = 3, instanceId = "watched-dev-host-test",
                    processStartUtc = process.StartTime.ToUniversalTime().ToString("O"),
                    sourceRoot = runtime.OwnerRoot, lane = "dev", port, pid = process.Id
                }));
                Environment.SetEnvironmentVariable(HostEndpoint.HostBaseUrlVariable, "http://127.0.0.1:1");

                Assert.That(TsHostLauncher.EnsureRunning().WatcherOwnsStartup, Is.True);
                var serve = ReplyToProbe();
                try {
                    Assert.That(HostEndpoint.ResolveHostBaseUrl(), Is.EqualTo($"http://127.0.0.1:{port}"));
                    Assert.That(() => HostEndpoint.ResolveHostBaseUrl("http://127.0.0.1:1"),
                        Throws.InvalidOperationException.With.Message.Contains("Host override"));
                } finally {
                    stop.Cancel();
                    try { await serve; } catch (OperationCanceledException) when (stop.IsCancellationRequested) { }
                }
            } finally {
                Environment.SetEnvironmentVariable(HostEndpoint.HostBaseUrlVariable, previous);
                File.Delete(service);
                File.Delete(watcher);
            }

            async Task ReplyToProbe() {
                using var client = await listener.AcceptTcpClientAsync(stop.Token);
                using var stream = client.GetStream();
                using var reader = new StreamReader(stream);
                while (await reader.ReadLineAsync(stop.Token) is { Length: > 0 }) { }
                var body = JsonSerializer.SerializeToUtf8Bytes(new {
                    lane = "dev", serviceName = name, processId = process.Id, sourceRoot = runtime.OwnerRoot
                });
                await stream.WriteAsync(System.Text.Encoding.ASCII.GetBytes(
                    $"HTTP/1.1 200 OK\r\nContent-Length: {body.Length}\r\nConnection: close\r\n\r\n"), stop.Token);
                await stream.WriteAsync(body, stop.Token);
            }
        }

        [Test]
        public void Dev_host_launcher_resolves_workspace_local_cmd_shims() {
            var dir = Path.Combine(Path.GetTempPath(), $"pe-dev-shim-{Guid.NewGuid():N}");
            var bin = Path.Combine(dir, "node_modules", ".bin");
            Directory.CreateDirectory(bin);
            try {
                var vpCmd = Path.Combine(bin, "vp.cmd");
                File.WriteAllText(vpCmd, "@echo off\r\n");

                var start = TsHostLauncher.CreateDevStartInfo("vp run @pe/host#attach", dir);
                Assert.That(start.FileName, Is.EqualTo("cmd.exe"));
                Assert.That(start.Arguments, Is.EqualTo($"/d /s /c \"\"{vpCmd}\" run @pe/host#attach\""));
                Assert.That(start.WorkingDirectory, Is.EqualTo(dir));
                Assert.That(start.UseShellExecute, Is.False);
            } finally {
                Directory.Delete(dir, recursive: true);
            }
        }

        // A fresh load context has fresh statics: an unconfigured process reads nothing, it refuses.
        [Test]
        public void An_unconfigured_process_refuses_instead_of_guessing() {
            var context = new AssemblyLoadContext("unconfigured-runtime", isCollectible: true);
            try {
                var assembly = context.LoadFromAssemblyPath(typeof(ProductRuntimeLayout).Assembly.Location);
                var current = assembly.GetType(typeof(ProductRuntimeLayout).FullName!)!.GetProperty(nameof(ProductRuntimeLayout.Current))!;
                var error = Assert.Throws<TargetInvocationException>(() => current.GetValue(null))!.InnerException;
                Assert.That(error, Is.InstanceOf<InvalidOperationException>().With.Message.Contains("did not configure"));
            } finally {
                context.Unload();
            }
        }
    }
}
