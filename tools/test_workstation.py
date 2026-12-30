"""Unit tests for cross-OS workstation diagnostics and setup helpers."""
import io
import json
import ntpath
import os
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile
import tomllib
import unittest
from unittest.mock import patch
import xml.etree.ElementTree as ET

import workstation

# The fakes answer with mise.toml's pin, so a pin bump does not turn doctor's other rows into blocks.
WIRED = [
    workstation.Wiring("Git hooks", "ok", "core.hooksPath = /repo/tools/git-hooks"),
    workstation.Wiring("Skills link", "ok", ".claude/skills -> .agents/skills"),
]
NODE_PIN = tomllib.loads((workstation.ROOT / "mise.toml").read_text(encoding="utf-8"))["tools"]["node"]


class WorkstationTests(unittest.TestCase):
    def test_wsl_windows_filesystem_detection(self):
        self.assertTrue(workstation.is_wsl_windows_fs("WSL", Path("/mnt/c/Users/dev/Pe.Tools"), "9p"))
        self.assertTrue(workstation.is_wsl_windows_fs("WSL", Path("/home/dev/Pe.Tools"), "drvfs"))
        self.assertFalse(workstation.is_wsl_windows_fs("WSL", Path("/home/dev/Pe.Tools"), "ext4"))
        self.assertFalse(workstation.is_wsl_windows_fs("Windows", Path("C:/Users/dev/Pe.Tools"), "NTFS"))
        self.assertFalse(workstation.is_wsl_windows_fs("Linux", Path("/home/dev/Pe.Tools"), "ext4"))
        self.assertFalse(workstation.is_wsl_windows_fs("macOS", Path("/Users/dev/Pe.Tools"), "apfs"))

    def test_dotnet_check_accepts_sdk_plus_runtime_split(self):
        sdks = "9.0.308 [C:\\Program Files\\dotnet\\sdk]\n10.0.203 [C:\\Program Files\\dotnet\\sdk]\n"
        runtimes = (
            "Microsoft.NETCore.App 8.0.21 [C:\\Program Files\\dotnet\\shared\\Microsoft.NETCore.App]\n"
            "Microsoft.NETCore.App 10.0.10 [C:\\Program Files\\dotnet\\shared\\Microsoft.NETCore.App]\n"
        )
        ok, detail = workstation.check_dotnet(["10.0", "8.0"], sdks, runtimes, "10.0")
        self.assertTrue(ok, detail)
        self.assertIn("10.0.203", detail)
        self.assertIn("8.0", detail)

        # Missing the pinned 10.0 SDK must fail even if 10.0 runtime is present.
        missing_sdk_ok, _ = workstation.check_dotnet(["10.0", "8.0"], "8.0.404 [sdk]\n", runtimes, "10.0")
        self.assertFalse(missing_sdk_ok)

    def test_parse_nuget_env_credential(self):
        login, token = workstation.parse_nuget_env_credential(
            "Username=octocat;Password=secret=value;ValidAuthenticationTypes=Basic"
        )
        self.assertEqual(("octocat", "secret=value"), (login, token))
        self.assertEqual((None, None), workstation.parse_nuget_env_credential("Username=octocat"))
        self.assertEqual((None, None), workstation.parse_nuget_env_credential(""))

    def test_sdk_source_precedence(self):
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp).resolve()  # the code resolves too; a CI temp dir can be an 8.3 short path
            explicit = root / "explicit-feed"
            explicit.mkdir()
            with patch.dict(os.environ, {"PE_SDK_FEED": str(explicit)}, clear=False):
                source = workstation.resolve_sdk_source()
                self.assertEqual("local", source.kind)
                self.assertEqual(str(explicit), source.feed)

            home = root / "home"
            local_feed = home / "source/feeds/pe-revit-sdk/0.1.0-beta.232"
            local_feed.mkdir(parents=True)
            with (
                patch.dict(os.environ, {"PE_SDK_FEED": ""}, clear=False),
                patch.object(workstation, "sdk_pin", return_value="0.1.0-beta.232"),
                patch.object(Path, "home", return_value=home),
            ):
                source = workstation.resolve_sdk_source()
                self.assertEqual("local", source.kind)
                self.assertIn("pe-revit-sdk", source.feed)

            empty_home = root / "empty-home"
            empty_home.mkdir()
            with (
                patch.dict(
                    os.environ,
                    {
                        "PE_SDK_FEED": "",
                        workstation.CREDENTIAL_ENV: "Username=ci;Password=tok;ValidAuthenticationTypes=Basic",
                    },
                    clear=False,
                ),
                patch.object(workstation, "sdk_pin", return_value="0.1.0-beta.232"),
                patch.object(Path, "home", return_value=empty_home),
            ):
                source = workstation.resolve_sdk_source()
                self.assertEqual("github", source.kind)
                self.assertEqual(("ci", "tok"), (source.login, source.token))

            cached_model = empty_home / "cache/pe.revit.sdk/0.1.0-beta.232/models/DocFenceContract.tla"
            cached_model.parent.mkdir(parents=True)
            cached_model.write_text("---- MODULE DocFenceContract ----\n", encoding="utf-8")
            with (
                patch.dict(os.environ, {"PE_SDK_FEED": "", workstation.CREDENTIAL_ENV: ""}, clear=False),
                patch.object(workstation, "sdk_pin", return_value="0.1.0-beta.232"),
                patch.object(Path, "home", return_value=empty_home),
                patch.object(workstation, "gh_credential", return_value=(None, None, workstation.AUTH_HINT)),
                patch.object(workstation, "sdk_model", return_value=cached_model),
            ):
                source = workstation.resolve_sdk_source()
                self.assertEqual("cache", source.kind)
                self.assertIn("gh auth refresh -s read:packages", source.detail)

    def test_display_row_needs_a_display_or_xvfb(self):
        self.assertEqual("ok", workstation.display_row({"DISPLAY": ":0"}, lambda _: None)[0])
        self.assertEqual("ok", workstation.display_row({}, lambda _: "/usr/bin/xvfb-run")[0])
        state, detail = workstation.display_row({}, lambda _: None)
        self.assertEqual("warn", state)
        self.assertIn("apt-get install -y xvfb", detail)

    def test_package_write_scope_reads_the_feed(self):
        # gh lists scopes quoted and comma-separated; on GitHub write:packages includes read.
        self.assertTrue(workstation.grants_package_read("'gist', 'read:org', 'read:packages', 'repo'"))
        self.assertTrue(workstation.grants_package_read("'repo', 'workflow', 'write:packages'"))
        self.assertFalse(workstation.grants_package_read("'gist', 'read:org', 'repo', 'workflow'"))

    def test_scratch_nuget_config_has_no_credentials(self):
        with tempfile.TemporaryDirectory() as temp:
            out = Path(temp) / "nuget.config"
            workstation.write_scratch_nuget_config(out, workstation.FEED_NAME, workstation.FEED)
            text = out.read_text(encoding="utf-8")
            self.assertNotIn("Password", text)
            self.assertNotIn("Username", text)
            tree = ET.fromstring(text)
            keys = {el.get("key"): el.get("value") for el in tree.findall("./packageSources/add")}
            self.assertEqual(workstation.FEED, keys[workstation.FEED_NAME])
            self.assertNotIn("pe-revit-sdk", keys)

    def test_a_second_local_feed_does_not_redirect_a_running_restore(self):
        with tempfile.TemporaryDirectory() as temp, patch.object(workstation, "ROOT", Path(temp)):
            first = workstation.SdkSource("local", "first", str(Path(temp) / "first"))
            other = workstation.SdkSource("local", "other", str(Path(temp) / "other"))
            _, env = workstation.sdk_restore_environment(first)
            workstation.sdk_restore_environment(other)
            sources = ET.parse(env["RestoreConfigFile"]).findall("./packageSources/add")
            self.assertEqual([s.get("value") for s in sources if s.get("key") == "pe-revit-sdk"], [first.feed])

    def test_the_nuget_config_outlives_the_command(self):
        # A kept Revit restores with it again on its next restart (2026-12-25).
        show = "import os; print(os.environ['RestoreConfigFile'])"
        done = [subprocess.run([sys.executable, "tools/workstation.py", "with-sdk-source", "--", sys.executable, "-c", show],
                               cwd=workstation.ROOT, capture_output=True, text=True) for _ in range(2)]
        paths = {run.stdout.strip().splitlines()[-1] for run in done if run.returncode == 0}
        if not paths:
            self.skipTest(done[0].stderr)
        self.assertEqual(len(paths), 1)
        self.assertNotIn("Password", Path(paths.pop()).read_text(encoding="utf-8"))

    def test_doctor_json_exits_zero_without_revit_on_portable_windows(self):
        def fake_probe(*args, **_kwargs):
            responses = {
                ("node", "--version"): f"v{NODE_PIN}\n",
                ("pnpm", "--version"): "11.13.1\n",
                ("java", "-version"): 'openjdk version "21.0.5"\n',
                ("dotnet", "--list-sdks"): "10.0.203 [sdk]\n",
                ("dotnet", "--list-runtimes"): "Microsoft.NETCore.App 8.0.21 [shared]\n",
                ("git", "--version"): "git version 2.56.1.windows.1\n",
                ("git", "config", "user.name"): "Desk Owner\n",
                ("git", "config", "user.email"): "owner@example.invalid\n",
            }
            if args in responses:
                return subprocess.CompletedProcess(args, 0, responses[args], "")
            if args[1:2] == ("--version",):
                return subprocess.CompletedProcess(args, 0, "Python 3.13.5\n", "")
            if args[0] == "powershell.exe":
                return subprocess.CompletedProcess(args, 0, '{"revit":[],"signing":0}\n', "")
            if args[:4] == ("dotnet", "tool", "run", "pe-revit"):
                return subprocess.CompletedProcess(args, 1, "", "")
            return subprocess.CompletedProcess(args, 0, "", "")

        with tempfile.TemporaryDirectory() as temp:
            model = Path(temp) / "pe.revit.sdk/0.1.0-beta.232/models/DocFenceContract.tla"
            model.parent.mkdir(parents=True)
            model.write_text("MODULE DocFenceContract", encoding="utf-8")
            buf = io.StringIO()
            with (
                patch.object(workstation, "platform_name", return_value="Windows"),
                patch.object(workstation, "filesystem", return_value="NTFS"),
                patch.object(workstation, "probe", side_effect=fake_probe),
                patch.object(
                    workstation,
                    "resolve_sdk_source",
                    return_value=workstation.SdkSource(kind="local", feed=temp, detail="local feed"),
                ),
                patch.object(workstation, "chromium_launches", return_value=True),
                patch.object(workstation, "sdk_model", return_value=model),
                patch.object(workstation, "clone_wiring", return_value=WIRED),
                patch.object(workstation, "windows_saved_path_rows", return_value=[("PATH node", "warn", "C:/x")]),
                patch("sys.stdout", buf),
            ):
                rc = workstation.doctor(as_json=True)
            self.assertEqual(0, rc)
            rows = {r["check"]: r for r in json.loads(buf.getvalue())}
            self.assertEqual("ok", rows["dotnet"]["state"])
            self.assertEqual("warn", rows["PATH node"]["state"])
            self.assertEqual("ok", rows["Git hooks"]["state"])
            self.assertEqual("ok", rows["Skills link"]["state"])
            self.assertEqual("ok", rows["git"]["state"])
            self.assertEqual("ok", rows["Git identity"]["state"])
            self.assertEqual("info", rows["Revit years"]["state"])
            self.assertEqual("info", rows["Signing certs"]["state"])

    def test_windows_git_floor_blocks_the_release_that_followed_junctions(self):
        self.assertTrue(workstation.check_windows_git("git version 2.54.0.windows.1\n")[0])
        self.assertTrue(workstation.check_windows_git("git version 2.56.1.windows.1\n")[0])
        ok, detail = workstation.check_windows_git("git version 2.53.0.windows.3\n")
        self.assertFalse(ok)
        self.assertIn("pnpm store", detail)
        self.assertFalse(workstation.check_windows_git("")[0])

    def test_probe_failure_surfaces_untrusted_mise_instead_of_mise_version(self):
        untrusted = subprocess.CompletedProcess(
            ("node", "--version"),
            1,
            "",
            "mise ERROR Config files in mise.toml are not trusted.\nmise ERROR Version: 2026.12.1\n",
        )
        detail = workstation.probe_failure_detail(untrusted, ["24"])
        self.assertIn("mise trust", detail)
        self.assertNotIn("2026.12.1", detail)

    def test_doctor_warns_without_blocking_on_warm_cache_only(self):
        def fake_probe(*args, **_kwargs):
            responses = {
                ("node", "--version"): f"v{NODE_PIN}\n",
                ("pnpm", "--version"): "11.13.1\n",
                ("java", "-version"): 'openjdk version "21.0.5"\n',
                ("dotnet", "--list-sdks"): "10.0.203 [sdk]\n",
                ("dotnet", "--list-runtimes"): "Microsoft.NETCore.App 8.0.21 [shared]\n",
                ("git", "--version"): "git version 2.56.1.windows.1\n",
            }
            if args in responses:
                return subprocess.CompletedProcess(args, 0, responses[args], "")
            if args[1:2] == ("--version",):
                return subprocess.CompletedProcess(args, 0, "Python 3.13.5\n", "")
            return subprocess.CompletedProcess(args, 0, "", "")

        with tempfile.TemporaryDirectory() as temp:
            model = Path(temp) / "pe.revit.sdk/0.1.0-beta.232/models/DocFenceContract.tla"
            model.parent.mkdir(parents=True)
            model.write_text("MODULE DocFenceContract", encoding="utf-8")
            buf = io.StringIO()
            with (
                patch.object(workstation, "platform_name", return_value="WSL"),
                patch.object(workstation, "filesystem", return_value="ext4"),
                patch.object(workstation, "probe", side_effect=fake_probe),
                patch.object(
                    workstation,
                    "resolve_sdk_source",
                    return_value=workstation.SdkSource(
                        kind="cache",
                        detail=f"warm NuGet cache (0.1.0-beta.232); next SDK bump needs auth — {workstation.AUTH_HINT}",
                    ),
                ),
                patch.object(workstation, "chromium_launches", return_value=True),
                patch.object(workstation, "sdk_model", return_value=model),
                patch.object(workstation, "clone_wiring", return_value=[
                    workstation.Wiring("Git hooks", "missing", "core.hooksPath was unset"), WIRED[1],
                ]),
                patch("sys.stdout", buf),
            ):
                rc = workstation.doctor(as_json=True)
            self.assertEqual(0, rc)
            rows = {r["check"]: r for r in json.loads(buf.getvalue())}
            self.assertEqual("warn", rows["Git hooks"]["state"], "unwired hooks warn; setup fixes them")
            self.assertFalse(any(name.startswith("PATH ") for name in rows), "the saved-PATH check is Windows-only")
            self.assertNotIn("git", rows, "no junctions off Windows, so no Git floor there")
            self.assertEqual("warn", rows["SDK source"]["state"])
            self.assertIn("gh auth refresh -s read:packages", rows["SDK source"]["detail"])
            self.assertEqual("warn", rows["Git identity"]["state"], "no author identity on a blank machine")
            self.assertIn("git config --global user.email", rows["Git identity"]["detail"])


def git(cwd, *args):
    subprocess.run(["git", *args], cwd=cwd, check=True, capture_output=True)


def make_dir_link(link, target):
    """A directory link the way this OS makes one: a junction on Windows, a symlink elsewhere."""
    if os.name == "nt":
        subprocess.run(["cmd", "/d", "/c", "mklink", "/J", str(link), str(target)], check=True, capture_output=True)
    else:
        os.symlink(target, link, target_is_directory=True)


class SdkSourceDisplayTests(unittest.TestCase):
    def test_token_is_usable_but_never_shown(self):
        sentinel = "SENTINEL-NOT-A-TOKEN-81"  # inert test string, not a credential
        src = workstation.SdkSource(kind="github", detail="x", token=sentinel)
        self.assertEqual(src.token, sentinel)
        for shown in (repr(src), str(src), f"{src}", f"{src!r}", "%s" % (src,)):
            self.assertNotIn(sentinel, shown)
            self.assertIn("github", shown)


class GeneratedFileMergeTests(unittest.TestCase):
    TABLE = "ts/packages/host-contracts/src/agent/generated/command-axes.generated.ts"

    def merge(self, ours, theirs, old_driver=False):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        root = Path(temp.name)
        table = root / self.TABLE
        table.parent.mkdir(parents=True)
        shutil.copy(Path(workstation.__file__).parents[1] / ".gitattributes", root)
        git(root, "init", "-q", "-b", "ours")
        for key, value in {"user.name": "t", "user.email": "t@example.invalid", "core.hooksPath": ""}.items():
            git(root, "config", key, value)
        if old_driver:
            git(root, "config", "merge.regen.driver", "true")

        def commit(rows):
            table.write_text("".join(f"{row}\n" for row in rows), encoding="utf-8")
            git(root, "add", "-A")
            git(root, "commit", "-q", "--allow-empty", "-m", "rows")

        base = ["a", "b", "c", "d", "e", "f"]
        commit(base)
        git(root, "switch", "-q", "-c", "theirs")
        commit(base + theirs)
        git(root, "switch", "-q", "ours")
        commit(ours + base)
        code = subprocess.run(["git", "merge", "-q", "--no-edit", "theirs"], cwd=root, capture_output=True).returncode
        unmerged = workstation.git_text(root, "diff", "--name-only", "--diff-filter=U")
        rows = table.read_text(encoding="utf-8").split()
        return code, unmerged, [row for row in rows if row not in base]

    def test_both_sides_changed_stops_with_a_conflict(self):
        for old_driver in (False, True):
            with self.subTest(old_driver=old_driver):
                self.assertEqual((1, self.TABLE, ["ours"]), self.merge(["ours"], ["theirs"], old_driver))

    def test_one_side_changed_merges_clean(self):
        for old_driver in (False, True):
            with self.subTest(old_driver=old_driver):
                self.assertEqual((0, "", ["theirs"]), self.merge([], ["theirs"], old_driver))
                self.assertEqual((0, "", ["ours"]), self.merge(["ours"], [], old_driver))


class CloneWiringTests(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name).resolve() / "repo"
        (self.root / ".agents/skills/demo").mkdir(parents=True)
        (self.root / ".agents/skills/demo/SKILL.md").write_text("demo\n", encoding="utf-8")
        (self.root / ".claude").mkdir()
        git(self.root, "init", "-q")
        self.hooks = self.root.as_posix() + "/tools/git-hooks"

    def config(self, key, root=None):
        return workstation.git_text(root or self.root, "config", "--local", "--get", key)

    def test_reports_then_wires_then_stays_idempotent(self):
        before = {w.check: w for w in workstation.clone_wiring(self.root)}
        self.assertEqual({"missing"}, {w.state for w in before.values()})
        self.assertEqual("", self.config("core.hooksPath"), "a check must not write")
        self.assertFalse(os.path.lexists(self.root / ".claude/skills"), "a check must not write")

        git(self.root, "config", "merge.regen.driver", "true")
        fixed = {w.check: w for w in workstation.clone_wiring(self.root, fix=True)}
        self.assertEqual({"fixed"}, {w.state for w in fixed.values()})
        self.assertEqual(self.hooks, self.config("core.hooksPath"))
        self.assertEqual("", self.config("merge.regen.driver"), "setup removes the driver older setups wrote")
        link = self.root / ".claude/skills"
        self.assertTrue(workstation.is_link(link))
        self.assertTrue((link / "demo/SKILL.md").is_file())

        again = workstation.clone_wiring(self.root, fix=True)
        self.assertEqual({"ok"}, {w.state for w in again})

    def test_worktree_takes_hooks_from_the_main_checkout(self):
        git(self.root, "-c", "user.name=t", "-c", "user.email=t@example.invalid", "commit", "-q", "--allow-empty", "-m", "x")
        tree = self.root.parent / "repo-wt"
        git(self.root, "worktree", "add", "-q", str(tree))
        (tree / ".agents/skills").mkdir(parents=True)
        workstation.clone_wiring(tree, fix=True)
        self.assertEqual(self.hooks, self.config("core.hooksPath", tree))
        self.assertTrue(workstation.is_link(tree / ".claude/skills"))

    def test_replaces_a_stale_hooks_path_and_says_what_it_was(self):
        git(self.root, "config", "core.hooksPath", "/old/checkout/tools/git-hooks")
        hooks = workstation.wire_git_hooks(self.root, fix=True)
        self.assertEqual("fixed", hooks.state)
        self.assertIn("/old/checkout/tools/git-hooks", hooks.detail)
        self.assertEqual(self.hooks, self.config("core.hooksPath"))

    def test_never_replaces_a_real_directory(self):
        real = self.root / ".claude/skills"
        real.mkdir()
        (real / "mine.md").write_text("keep\n", encoding="utf-8")
        result = workstation.wire_skills_link(self.root, fix=True)
        self.assertEqual("conflict", result.state)
        self.assertIn("real directory", result.detail)
        self.assertEqual("keep\n", (real / "mine.md").read_text(encoding="utf-8"))

    def test_never_replaces_a_link_pointing_elsewhere(self):
        elsewhere = self.root.parent / "elsewhere"
        elsewhere.mkdir()
        make_dir_link(self.root / ".claude/skills", elsewhere)
        result = workstation.wire_skills_link(self.root, fix=True)
        self.assertEqual("conflict", result.state)
        self.assertIn("elsewhere", result.detail)
        self.assertEqual(os.path.realpath(elsewhere), os.path.realpath(self.root / ".claude/skills"))


MISE = r"C:\Users\dev\AppData\Local\mise"
SHIMS = MISE + r"\shims"
PINS = {"node": NODE_PIN, "pnpm": "11.13.1", "python": "3.13", "java": "temurin-21", "dotnet": ["10.0", "8.0"]}
SHIM_FILES = {SHIMS + "\\" + tool + ".exe" for tool in PINS}


def fake_lookup(files, outputs, dead=()):
    """A filesystem of `files` whose directories exist unless named in `dead`; `outputs` keyed by (exe, args)."""
    dirs = {ntpath.normcase(ntpath.dirname(f)) for f in files}
    return workstation.PathLookup(
        is_dir=lambda d: ntpath.normcase(ntpath.normpath(d)) in dirs and d not in dead,
        is_file=lambda f: f in files,
        run=lambda exe, args: outputs.get((exe, tuple(args))),
    )


def rows_of(machine, user, lookup):
    rows = workstation.saved_path_rows(machine, user, PINS, lookup, MISE, "10.0")
    return {name.removeprefix("PATH "): (state, detail) for name, state, detail in rows}


class SetupHousekeepingTests(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name)

    @unittest.skipIf(os.name == "nt", "Windows NTFS does not store POSIX execute bits")
    def test_posix_setup_restores_hook_executable_bits(self):
        hooks = self.root / "tools" / "git-hooks"
        hooks.mkdir(parents=True)
        hook = hooks / "pre-commit"
        hook.write_text("#!/bin/sh\n", encoding="utf-8")
        hook.chmod(0o644)
        workstation.ensure_hook_modes(self.root, windows=False)
        self.assertEqual(0o111, hook.stat().st_mode & 0o111)

    def test_windows_setup_creates_artifacts_and_opts_out_of_indexing(self):
        with patch.object(workstation.subprocess, "run") as run:
            workstation.hide_artifacts_from_search(self.root, windows=True)
        self.assertTrue((self.root / ".artifacts").is_dir())
        run.assert_called_once()
        self.assertEqual(["attrib.exe", "+I", str(self.root / ".artifacts")], run.call_args.args[0])

    def test_posix_setup_leaves_artifacts_alone(self):
        with patch.object(workstation.subprocess, "run") as run:
            workstation.hide_artifacts_from_search(self.root, windows=False)
        run.assert_not_called()
        self.assertFalse((self.root / ".artifacts").exists())


class SavedPathTests(unittest.TestCase):
    def test_shim_wins(self):
        rows = rows_of(r"C:\Windows\system32", SHIMS, fake_lookup(SHIM_FILES, {}))
        self.assertEqual({"ok"}, {state for state, _ in rows.values()})
        self.assertIn("mise shim", rows["node"][1])

    def test_system_binary_wins_and_satisfies_the_pin(self):
        python = r"C:\Program Files\Python313\python.exe"
        lookup = fake_lookup(SHIM_FILES | {python}, {(python, ("--version",)): "Python 3.13.5\n"})
        state, detail = rows_of(r"C:\Program Files\Python313", SHIMS, lookup)["python"]
        self.assertEqual("warn", state)
        self.assertIn(python, detail)
        self.assertIn("beats mise's shim", detail)
        self.assertIn("satisfies pin 3.13", detail)

    def test_system_binary_wins_and_misses_the_pin(self):
        java = r"C:\Program Files\Microsoft\jdk-17\bin\java.exe"
        lookup = fake_lookup(SHIM_FILES | {java}, {(java, ("-version",)): 'openjdk version "17.0.12" 2024-07-16\n'})
        state, detail = rows_of(r"C:\Program Files\Microsoft\jdk-17\bin", SHIMS, lookup)["java"]
        self.assertEqual("block", state)
        self.assertIn(java, detail)
        self.assertIn("does not satisfy pin 21", detail)

    def test_dotnet_with_runtimes_but_no_sdk_blocks(self):
        dotnet = r"C:\Program Files\dotnet\dotnet.exe"
        outputs = {
            (dotnet, ("--list-sdks",)): "",
            (dotnet, ("--list-runtimes",)): (
                "Microsoft.NETCore.App 8.0.21 [C:\\Program Files\\dotnet\\shared\\Microsoft.NETCore.App]\n"
                "Microsoft.NETCore.App 10.0.1 [C:\\Program Files\\dotnet\\shared\\Microsoft.NETCore.App]\n"
            ),
        }
        state, detail = rows_of("C:\\Program Files\\dotnet\\", SHIMS, fake_lookup(SHIM_FILES | {dotnet}, outputs))["dotnet"]
        self.assertEqual("block", state)
        self.assertIn(dotnet, detail)
        self.assertIn("runtimes: 8.0, 10.0", detail)

    def test_dotnet_with_the_pinned_sdk_only_warns(self):
        dotnet = r"C:\Program Files\dotnet\dotnet.exe"
        outputs = {
            (dotnet, ("--list-sdks",)): "10.0.203 [C:\\Program Files\\dotnet\\sdk]\n",
            (dotnet, ("--list-runtimes",)): "Microsoft.NETCore.App 8.0.21 [x]\nMicrosoft.NETCore.App 10.0.5 [x]\n",
        }
        state, _ = rows_of(r"C:\Program Files\dotnet", SHIMS, fake_lookup(SHIM_FILES | {dotnet}, outputs))["dotnet"]
        self.assertEqual("warn", state)

    def test_dead_entry_is_skipped(self):
        gone = r"C:\Program Files\nodejs"
        lookup = fake_lookup(SHIM_FILES | {gone + r"\node.exe"}, {}, dead={gone})
        machine = f"%SystemRoot%;{gone};;  ;\"C:\\Windows\""
        self.assertEqual("ok", rows_of(machine, SHIMS, lookup)["node"][0])

    def test_tool_missing_everywhere_blocks(self):
        rows = rows_of(r"C:\Windows", r"C:\Users\dev\bin", fake_lookup({r"C:\Windows\notepad.exe"}, {}))
        state, detail = rows["pnpm"]
        self.assertEqual("block", state)
        self.assertIn("not on it either", detail)

    def test_shim_match_ignores_case(self):
        pnpm = r"c:\users\DEV\appdata\local\MISE\shims\pnpm.cmd"
        lookup = fake_lookup({pnpm}, {})
        self.assertEqual("ok", rows_of("", ntpath.dirname(pnpm), lookup)["pnpm"][0])

    def test_machine_path_beats_user_path(self):
        node = r"D:\tools\node.exe"
        lookup = fake_lookup(SHIM_FILES | {node}, {(node, ("--version",)): "v20.1.0\n"})
        self.assertEqual("ok", rows_of("", f"{SHIMS};D:\\tools", lookup)["node"][0])
        self.assertEqual("block", rows_of(r"D:\tools", SHIMS, lookup)["node"][0])


class BuildLaneTests(unittest.TestCase):
    def test_only_builds_take_the_build_lane(self):
        pe_revit = ["dotnet", "tool", "run", "pe-revit", "--"]
        for command, laned in (
            (["dotnet", "build", "dotnet/Pe.App/Pe.App.csproj"], True),
            (["dotnet", "tool", "restore"], False),
            ([*pe_revit, "test", "--project", "dotnet/Pe.Shared.Tests/Pe.Shared.Tests.csproj"], True),
            ([*pe_revit, "test", "--project", "dotnet/Pe.Revit.Tests/Pe.Revit.Tests.csproj"], False),
            ([*pe_revit, "test"], False),
            ([*pe_revit, "session", "start", "--project", "Pe.App"], False),
            (["node", "ts/scripts/prove-installer.ts", "revit"], False),
            ([sys.executable, "tools/acceptance.py", "setup", "check"], False),
        ):
            with self.subTest(command=command):
                self.assertEqual(laned, workstation.takes_build_lane(command))


@unittest.skipIf(os.name == "nt", "POSIX signals")
class StopTests(unittest.TestCase):
    def test_sigterm_stops_the_command_it_wraps(self):
        with tempfile.TemporaryDirectory() as temp:
            env = {**os.environ, "PE_SDK_FEED": temp, "PE_MACHINE_RESERVATION_HOME": temp}
            wrapper = subprocess.Popen(
                [sys.executable, workstation.__file__, "with-sdk-source", "--", sys.executable, "-c",
                 "import os, signal, sys, time; signal.signal(signal.SIGTERM, lambda *_: sys.exit(0));"
                 "print(os.getpid(), flush=True); time.sleep(60)"],
                env=env, stdout=subprocess.PIPE, text=True)
            command = int(next(line for line in wrapper.stdout if line.strip().isdigit()))
            wrapper.terminate()
            self.assertEqual(143, wrapper.wait(timeout=10))
            wrapper.stdout.close()
            with self.assertRaises(ProcessLookupError):
                os.kill(command, 0)


class CleanroomSdkWorkstationTests(unittest.TestCase):
    def test_local_feed_has_pin_reads_feed_manifest(self):
        with tempfile.TemporaryDirectory() as temp:
            feed = Path(temp)
            (feed / "feed-manifest.json").write_text(
                json.dumps({"version": "2.0.0-cleanroom.22", "artifacts": []}),
                encoding="utf-8",
            )
            self.assertTrue(workstation.local_feed_has_pin(feed, "2.0.0-cleanroom.22"))
            self.assertFalse(workstation.local_feed_has_pin(feed, "2.0.0-cleanroom.99"))

    def test_with_sdk_source_auto_passes_configfile_to_dotnet_tool_restore(self):
        with tempfile.TemporaryDirectory() as temp:
            cfg = Path(temp) / "nuget-test.config"
            cfg.write_text("<configuration/>", encoding="utf-8")
            with (
                patch.object(
                    workstation,
                    "resolve_sdk_source",
                    return_value=workstation.SdkSource("local", "local", temp),
                ),
                patch.object(workstation, "takes_build_lane", return_value=False),
                patch.object(workstation, "sdk_restore_environment", return_value=(cfg, {})),
                patch.object(workstation, "seed_sdk", return_value=0),
                patch.object(workstation, "run_command", return_value=0) as run_cmd,
            ):
                rc = workstation.with_sdk_source(["dotnet", "tool", "restore"])
            self.assertEqual(0, rc)
            self.assertEqual(
                ("dotnet", "tool", "restore", "--configfile", str(cfg)),
                run_cmd.call_args.args,
            )

    def test_windows_inventory_delegates_to_pe_revit_doctor_json(self):
        payload = {
            "revitInstalls": [{"majorYear": 2025}, {"majorYear": 2026}],
            "codeSigningCertCount": 2,
        }
        with patch.object(
            workstation,
            "probe",
            return_value=subprocess.CompletedProcess([], 0, json.dumps(payload), ""),
        ) as mocked:
            inv = workstation.windows_inventory()
        self.assertEqual({"revit": ["2025", "2026"], "signing": 2}, inv)
        mocked.assert_called_once_with("dotnet", "tool", "run", "pe-revit", "--", "doctor", "--json")

    def test_lockfile_npm_client_spec_reads_repo_lockfile(self):
        sri, version = workstation.lockfile_npm_client_spec()
        self.assertIsNotNone(sri)
        self.assertTrue(sri.startswith("sha512-"), sri)
        self.assertEqual(workstation.sdk_pin(), version)

    def test_stage_npm_client_from_local_feed_verifies_sha256_and_lockfile_sri(self):
        import base64
        import hashlib

        payload = b"fake-pe-revit-client-tarball-bytes"
        sha256 = hashlib.sha256(payload).hexdigest()
        sri = "sha512-" + base64.b64encode(hashlib.sha512(payload).digest()).decode("ascii")
        pin = "2.0.0-cleanroom.22"

        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            feed = root / "feed"
            (feed / "npm").mkdir(parents=True)
            tgz = feed / "npm" / f"pe-revit-client-{pin}.tgz"
            tgz.write_bytes(payload)
            (feed / "feed-manifest.json").write_text(
                json.dumps({
                    "version": pin,
                    "artifacts": [{"kind": "npm", "relativePath": f"npm/pe-revit-client-{pin}.tgz", "sha256": sha256}],
                }),
                encoding="utf-8",
            )
            lockfile = root / "pnpm-lock.yaml"
            lockfile.write_text(
                "packages:\n"
                "  '@positive-energy/revit-client@file:../.artifacts/sdk/pe-revit-client.tgz':\n"
                f"    resolution: {{integrity: {sri}, tarball: file:../.artifacts/sdk/pe-revit-client.tgz}}\n"
                f"    version: {pin}\n",
                encoding="utf-8",
            )
            src = workstation.SdkSource("local", "local feed", str(feed))
            with (
                patch.object(workstation, "ROOT", root),
                patch.object(workstation, "sdk_pin", return_value=pin),
            ):
                rc = workstation.stage_npm_client(src, lockfile=lockfile)
                self.assertEqual(0, rc)
                dest = workstation.sdk_npm_tarball_destination()
                self.assertEqual(payload, dest.read_bytes())

                # Stale/corrupted staged tarball is replaced cleanly from feed.
                dest.write_bytes(b"corrupt")
                self.assertEqual(0, workstation.stage_npm_client(src, lockfile=lockfile))
                self.assertEqual(payload, dest.read_bytes())

                # Tampered feed tarball fails lockfile integrity and does not overwrite dest.
                tgz.write_bytes(b"tampered-bytes")
                (feed / "feed-manifest.json").write_text(
                    json.dumps({
                        "version": pin,
                        "artifacts": [{"kind": "npm", "relativePath": f"npm/pe-revit-client-{pin}.tgz", "sha256": hashlib.sha256(b"tampered-bytes").hexdigest()}],
                    }),
                    encoding="utf-8",
                )
                dest.unlink()
                err = io.StringIO()
                with patch("sys.stderr", err):
                    self.assertEqual(1, workstation.stage_npm_client(src, lockfile=lockfile))
                self.assertIn("integrity mismatch", err.getvalue())
                self.assertFalse(dest.exists())

                # Tampered feed-manifest sha256 fails before writing.
                tgz.write_bytes(payload)
                (feed / "feed-manifest.json").write_text(
                    json.dumps({
                        "version": pin,
                        "artifacts": [{"kind": "npm", "relativePath": f"npm/pe-revit-client-{pin}.tgz", "sha256": "0" * 64}],
                    }),
                    encoding="utf-8",
                )
                err = io.StringIO()
                with patch("sys.stderr", err):
                    self.assertEqual(1, workstation.stage_npm_client(src, lockfile=lockfile))
                self.assertIn("SHA-256 mismatch", err.getvalue())
                self.assertFalse(dest.exists())

    def test_stage_npm_client_from_default_local_feed_when_env_unset(self):
        import base64
        import hashlib

        payload = b"default-home-feed-tgz-bytes"
        sha256 = hashlib.sha256(payload).hexdigest()
        sri = "sha512-" + base64.b64encode(hashlib.sha512(payload).digest()).decode("ascii")
        pin = "2.0.0-cleanroom.24"

        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            home = root / "home"
            feed = home / "source/feeds/pe-revit-sdk"
            (feed / "npm").mkdir(parents=True)
            (feed / "npm" / f"pe-revit-client-{pin}.tgz").write_bytes(payload)
            (feed / "feed-manifest.json").write_text(
                json.dumps({
                    "version": pin,
                    "artifacts": [{"kind": "npm", "relativePath": f"npm/pe-revit-client-{pin}.tgz", "sha256": sha256}],
                }),
                encoding="utf-8",
            )
            lockfile = root / "pnpm-lock.yaml"
            lockfile.write_text(
                "packages:\n"
                "  '@positive-energy/revit-client@file:../.artifacts/sdk/pe-revit-client.tgz':\n"
                f"    resolution: {{integrity: {sri}, tarball: file:../.artifacts/sdk/pe-revit-client.tgz}}\n"
                f"    version: {pin}\n",
                encoding="utf-8",
            )
            with (
                patch.dict(os.environ, {"PE_SDK_FEED": ""}, clear=False),
                patch.object(workstation, "ROOT", root),
                patch.object(workstation, "sdk_pin", return_value=pin),
                patch.object(Path, "home", return_value=home),
            ):
                self.assertEqual(0, workstation.stage_npm_client(lockfile=lockfile))
                self.assertEqual(payload, workstation.sdk_npm_tarball_destination().read_bytes())

    def test_stage_npm_client_from_github_release_asset_verifies_sri(self):
        import base64
        import hashlib

        payload = b"github-release-asset-tgz-bytes"
        sri = "sha512-" + base64.b64encode(hashlib.sha512(payload).digest()).decode("ascii")
        pin = "2.0.0-cleanroom.24"
        asset_url = f"https://api.github.com/repos/positive-energy-labs/Pe.Revit.Sdk/releases/assets/42"
        release_bytes = json.dumps({
            "assets": [{"name": f"pe-revit-client-{pin}.tgz", "url": asset_url}],
        }).encode("utf-8")
        seen_calls = []

        def fake_fetch(url, token="", accept=""):
            seen_calls.append((url, token, accept))
            if url == asset_url:
                return payload
            return release_bytes

        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            empty_home = root / "empty-home"
            empty_home.mkdir()
            lockfile = root / "pnpm-lock.yaml"
            lockfile.write_text(
                "packages:\n"
                "  '@positive-energy/revit-client@file:../.artifacts/sdk/pe-revit-client.tgz':\n"
                f"    resolution: {{integrity: {sri}, tarball: file:../.artifacts/sdk/pe-revit-client.tgz}}\n"
                f"    version: {pin}\n",
                encoding="utf-8",
            )
            with (
                patch.dict(os.environ, {"PE_SDK_FEED": "", "GH_TOKEN": "tok-gh-123"}, clear=False),
                patch.object(workstation, "ROOT", root),
                patch.object(workstation, "sdk_pin", return_value=pin),
                patch.object(Path, "home", return_value=empty_home),
                patch.object(workstation, "locate_cached_nuget_npm_tarball", return_value=None),
                patch.object(workstation, "fetch_url_bytes", side_effect=fake_fetch),
            ):
                self.assertEqual(0, workstation.stage_npm_client(lockfile=lockfile))
                self.assertEqual(payload, workstation.sdk_npm_tarball_destination().read_bytes())
        self.assertEqual(2, len(seen_calls))
        self.assertIn(f"/releases/tags/v{pin}", seen_calls[0][0])
        self.assertEqual("tok-gh-123", seen_calls[0][1])
        self.assertEqual("application/vnd.github+json", seen_calls[0][2])
        self.assertEqual(asset_url, seen_calls[1][0])
        self.assertEqual("application/octet-stream", seen_calls[1][2])

    def test_stage_npm_client_hydrates_from_cached_nuget_sdk_package(self):
        import base64
        import hashlib

        payload = b"cached-nuget-sdk-bundled-npm-tgz-bytes"
        sri = "sha512-" + base64.b64encode(hashlib.sha512(payload).digest()).decode("ascii")
        pin = "2.0.0-cleanroom.35"

        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            empty_home = root / "empty-home"
            empty_home.mkdir()
            nuget_pkgs = root / "nuget-packages"
            bundled = nuget_pkgs / "pe.revit.sdk" / pin.lower() / "npm" / f"pe-revit-client-{pin}.tgz"
            bundled.parent.mkdir(parents=True)
            bundled.write_bytes(payload)
            lockfile = root / "pnpm-lock.yaml"
            lockfile.write_text(
                "packages:\n"
                "  '@positive-energy/revit-client@file:../.artifacts/sdk/pe-revit-client.tgz':\n"
                f"    resolution: {{integrity: {sri}, tarball: file:../.artifacts/sdk/pe-revit-client.tgz}}\n"
                f"    version: {pin}\n",
                encoding="utf-8",
            )
            with (
                patch.dict(os.environ, {"PE_SDK_FEED": "", "NUGET_PACKAGES": str(nuget_pkgs), "GH_TOKEN": ""}, clear=False),
                patch.object(workstation, "ROOT", root),
                patch.object(workstation, "sdk_pin", return_value=pin),
                patch.object(Path, "home", return_value=empty_home),
                patch.object(workstation, "download_npm_client_from_github_release", side_effect=AssertionError("must not hit GitHub")),
            ):
                self.assertEqual(0, workstation.stage_npm_client(lockfile=lockfile))
                self.assertEqual(payload, workstation.sdk_npm_tarball_destination().read_bytes())


if __name__ == "__main__":
    unittest.main()
