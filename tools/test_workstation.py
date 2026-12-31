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

    def test_display_row_needs_a_display_or_xvfb(self):
        self.assertEqual("ok", workstation.display_row({"DISPLAY": ":0"}, lambda _: None)[0])
        self.assertEqual("ok", workstation.display_row({}, lambda _: "/usr/bin/xvfb-run")[0])
        state, detail = workstation.display_row({}, lambda _: None)
        self.assertEqual("warn", state)
        self.assertIn("apt-get install -y xvfb", detail)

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
            if args[:4] == ("dotnet", "tool", "run", "pe-sdk"):
                return subprocess.CompletedProcess(args, 1, "", "")
            return subprocess.CompletedProcess(args, 0, "", "")

        with tempfile.TemporaryDirectory() as temp:
            model = Path(temp) / "pesdk/0.1.0-beta.232/models/DocFenceContract.tla"
            model.parent.mkdir(parents=True)
            model.write_text("MODULE DocFenceContract", encoding="utf-8")
            buf = io.StringIO()
            with (
                patch.object(workstation, "platform_name", return_value="Windows"),
                patch.object(workstation, "filesystem", return_value="NTFS"),
                patch.object(workstation, "probe", side_effect=fake_probe),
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

    def test_doctor_warns_without_blocking_on_unwired_hooks_and_missing_identity(self):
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
            model = Path(temp) / "pesdk/0.1.0-beta.232/models/DocFenceContract.tla"
            model.parent.mkdir(parents=True)
            model.write_text("MODULE DocFenceContract", encoding="utf-8")
            buf = io.StringIO()
            with (
                patch.object(workstation, "platform_name", return_value="WSL"),
                patch.object(workstation, "filesystem", return_value="ext4"),
                patch.object(workstation, "probe", side_effect=fake_probe),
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
        pe_revit = ["dotnet", "tool", "run", "pe-sdk", "--"]
        for command, laned in (
            (["dotnet", "build", "dotnet/Pe.App/Pe.App.csproj"], True),
            (["dotnet", "tool", "restore"], False),
            ([*pe_revit, "test", "--project", "dotnet/Pe.Shared.Tests/Pe.Shared.Tests.csproj"], True),
            ([*pe_revit, "test", "--project", "dotnet/Pe.Revit.Tests/Pe.Revit.Tests.csproj"], False),
            ([*pe_revit, "test"], False),
            ([*pe_revit, "session", "start", "--project", "Pe.App"], False),
            (["node", "ts/scripts/prove-installer.ts", "revit"], False),
            ([sys.executable, "tools/workstation.py", "doctor"], False),
        ):
            with self.subTest(command=command):
                self.assertEqual(laned, workstation.takes_build_lane(command))
        out = subprocess.check_output(
            [sys.executable, workstation.__file__, "build-lane", "--", sys.executable, "-c",
             "import os; print(os.environ.get('MSBUILDDISABLENODEREUSE', ''))"],
            env={k: v for k, v in os.environ.items() if k != "MSBUILDDISABLENODEREUSE"},
            text=True,
        )
        self.assertEqual("1", out.strip())


@unittest.skipIf(os.name == "nt", "POSIX signals")
class StopTests(unittest.TestCase):
    def test_sigterm_stops_the_command_it_wraps(self):
        with tempfile.TemporaryDirectory() as temp:
            env = {**os.environ, "PE_MACHINE_RESERVATION_HOME": temp}
            wrapper = subprocess.Popen(
                [sys.executable, workstation.__file__, "build-lane", "--", sys.executable, "-c",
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
        mocked.assert_called_once_with("dotnet", "tool", "run", "pe-sdk", "--", "doctor", "--json")


class RestoreDotnetTests(unittest.TestCase):
    def test_retries_once_without_http_cache_only_on_nu1603(self):
        calls = []

        def fake_runner(cmd, **_kwargs):
            calls.append(cmd)
            if len(calls) == 1:
                return subprocess.CompletedProcess(
                    cmd, 1, "Probe.csproj : error NU1603: PeSdk.Contracts 2.0.0-beta.10 was not found.\n", ""
                )
            return subprocess.CompletedProcess(cmd, 0, "Restored\n", "")

        buf = io.StringIO()
        with patch("sys.stdout", buf):
            rc = workstation.restore_dotnet("Pe.Tools.slnx", "-p:Configuration=Debug.R24", runner=fake_runner)
        self.assertEqual(0, rc)
        self.assertEqual(2, len(calls))
        self.assertNotIn("--no-http-cache", calls[0])
        self.assertIn("--no-http-cache", calls[1])

    def test_does_not_retry_other_restore_failures_or_success(self):
        for first_rc, out in ((0, "Restored\n"), (1, "error NU1101: Unable to find package Foo.\n")):
            with self.subTest(first_rc=first_rc):
                calls = []

                def fake_runner(cmd, **_kwargs):
                    calls.append(cmd)
                    return subprocess.CompletedProcess(cmd, first_rc, out, "")

                buf = io.StringIO()
                with patch("sys.stdout", buf):
                    rc = workstation.restore_dotnet("Pe.Tools.slnx", runner=fake_runner)
                self.assertEqual(first_rc, rc)
                self.assertEqual(1, len(calls))


if __name__ == "__main__":
    unittest.main()
