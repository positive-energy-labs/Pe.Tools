"""Unit tests for cross-OS workstation diagnostics and setup helpers."""
import io
import json
import os
from pathlib import Path
import subprocess
import tempfile
import tomllib
import unittest
from unittest.mock import patch
import xml.etree.ElementTree as ET

import workstation

# The fakes answer with mise.toml's pin, so a pin bump does not turn doctor's other rows into blocks.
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
            root = Path(temp)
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

    def test_doctor_json_exits_zero_without_revit_on_portable_windows(self):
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
            if args[0] == "powershell.exe":
                return subprocess.CompletedProcess(args, 0, '{"revit":[],"signing":0}\n', "")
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
                patch("sys.stdout", buf),
            ):
                rc = workstation.doctor(as_json=True)
            self.assertEqual(0, rc)
            rows = {r["check"]: r for r in json.loads(buf.getvalue())}
            self.assertEqual("ok", rows["dotnet"]["state"])
            self.assertEqual("ok", rows["git"]["state"])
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
                patch("sys.stdout", buf),
            ):
                rc = workstation.doctor(as_json=True)
            self.assertEqual(0, rc)
            rows = {r["check"]: r for r in json.loads(buf.getvalue())}
            self.assertNotIn("git", rows, "no junctions off Windows, so no Git floor there")
            self.assertEqual("warn", rows["SDK source"]["state"])
            self.assertIn("gh auth refresh -s read:packages", rows["SDK source"]["detail"])


if __name__ == "__main__":
    unittest.main()
