"""Regression tests for filesystem boundaries and the SSH transport."""
import base64
import json
from pathlib import Path
import re
import subprocess
import tempfile
import unittest
from unittest.mock import patch

import win_bridge
from win_bridge_runner import SDK, command_for, tracked_target
import worktree


def git(cwd, *args):
    return subprocess.check_output(["git", *args], cwd=cwd, text=True, stderr=subprocess.PIPE).strip()


class WorktreeTests(unittest.TestCase):
    def test_creates_sibling_and_keeps_original_base_when_repeated(self):
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp).resolve() / "canonical"
            root.mkdir()
            git(root, "init", "-q")
            git(root, "-c", "user.name=test", "-c", "user.email=t@example.com", "commit", "--allow-empty", "-qm", "base")
            base = git(root, "rev-parse", "HEAD")
            with patch.object(worktree, "git", side_effect=lambda *args: git(root, *args)):
                worktree.create("scratch", "HEAD", True)
                sibling = root.with_name("canonical-scratch")
                self.assertFalse(sibling.exists())
                worktree.create("scratch", "HEAD", False)
                worktree.create("scratch", None, False)
            record = json.loads((sibling / ".wt.json").read_text())
            self.assertEqual((str(root), base), (record["canonical_root"], record["base_sha"]))
            self.assertEqual(base, git(sibling, "rev-parse", "HEAD"))


class WindowsBridgeTests(unittest.TestCase):
    def test_cli_and_remote_payload_preserve_argument_boundaries(self):
        args = ["dotnet", "build", "space name.csproj", "'quoted' & %PATH%"]
        options = win_bridge.parse(["--", "--ref", "topic", "exec", "--", *args])
        self.assertEqual(("topic", "exec", args), (options.ref, options.mode, options.args))
        command, script = win_bridge.remote_command("win", {"args": args})
        self.assertEqual(["ssh", *win_bridge.SSH_OPTIONS, "win"], command[:6])
        self.assertIsNone(re.search(r"quoted|PATH", " ".join(command)))
        payload = re.search(r"\$payload = '([^']+)'", script)[1]
        self.assertEqual(args, json.loads(base64.b64decode(payload))["args"])

    def test_constructs_sdk_test_build_and_exec_commands(self):
        self.assertEqual(SDK + ["test", "--project", "project path", "--plan"],
                         command_for("test", ["project path", "--plan"]))
        self.assertEqual(["dotnet", "build", "project path", "-c", "Release.R25", "-p:PeIsolatedBuild=true"],
                         command_for("build", ["project path", "-c", "Release.R25"]))
        with self.assertRaises(ValueError):
            command_for("revit", ["test", "--attach", "someone-elses-session"])
        with self.assertRaises(ValueError):
            command_for("exec", ["dotnet", "tool", "run", "pe-revit", "--", "test"])

    def test_windows_proof_uses_a_tracked_checkout_target(self):
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp).resolve()
            git(root, "init", "-q")
            (root / "example.csproj").touch()
            git(root, "add", "example.csproj")
            tracked_target("example.csproj", {".csproj"}, root)
            for target in ("../example.csproj", "C:/example.csproj", "D:example.csproj"):
                with self.subTest(target=target), self.assertRaises(ValueError):
                    tracked_target(target, {".csproj"}, root)

    def test_bundle_transports_unpublished_commit_and_cleans_temporary_ref(self):
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            source, dest = root / "source", root / "dest"
            source.mkdir()
            dest.mkdir()
            for repo in (source, dest):
                git(repo, "init", "-q")
            git(source, "-c", "user.name=test", "-c", "user.email=t@example.com",
                "commit", "--allow-empty", "-qm", "local only")
            sha = git(source, "rev-parse", "HEAD")
            path = root / "test.bundle"
            ref = win_bridge.bundle(path, sha, source)
            self.assertEqual(f"{sha} {ref}", git(source, "bundle", "list-heads", str(path)))
            self.assertEqual("", git(source, "for-each-ref", "refs/pe-win"))
            git(dest, "fetch", str(path), ref)
            self.assertEqual(sha, git(dest, "rev-parse", "FETCH_HEAD"))


if __name__ == "__main__":
    unittest.main()
