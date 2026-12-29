"""Owned filesystem fixtures only: python tools/test_acceptance_teardown.py. No runtime contact."""

import json
import os
import platform
import shutil
import stat
import sys
import tempfile
import unittest
from contextlib import ExitStack
from pathlib import Path, PureWindowsPath
from unittest.mock import patch

import acceptance as a


class TeardownTests(unittest.TestCase):
    def setUp(self):
        self.container = Path(tempfile.mkdtemp(prefix="pe-accept-teardown-test-")).resolve()
        self.assertEqual(self.container.parent, Path(tempfile.gettempdir()).resolve())
        self.home = self.container / "Pe.Tools"
        self.home.mkdir()
        self.stack = ExitStack()
        self.addCleanup(self.stack.close)
        self.addCleanup(self.clean_fixture)
        self.stack.enter_context(patch.dict(os.environ))
        os.environ.pop("PE_ACCEPT_KEEP_HOME", None)
        self.state = {"home": str(self.home), "lane": "dev", "sessions": [], "revitBefore": []}
        self.stack.enter_context(patch.object(a, "load", return_value=self.state))
        self.stack.enter_context(patch.object(a, "service", return_value=None))
        self.stack.enter_context(patch.object(a, "census"))
        self.stack.enter_context(patch.object(a, "processes", return_value=[]))
        self.stack.enter_context(patch.object(a, "git", return_value=""))
        evidence = self.stack.enter_context(tempfile.TemporaryDirectory())
        self.stack.enter_context(patch.object(a, "run_dir", return_value=Path(evidence)))
        self.stack.enter_context(patch.object(a, "log"))
        for name in ("sdk", "http", "owner_files", "owner_home", "installed_identity"):
            self.stack.enter_context(patch.object(a, name, side_effect=AssertionError("runtime contact: " + name)))

    def clean_fixture(self):
        # Resolve and verify the one root allocated by this test before recursive cleanup.
        target = self.container.resolve()
        self.assertEqual(target, self.container)
        self.assertEqual(target.parent, Path(tempfile.gettempdir()).resolve())
        self.assertTrue(target.name.startswith("pe-accept-teardown-test-"))
        if target.exists():
            shutil.rmtree("\\\\?\\" + str(target) if os.name == "nt" else target)

    def test_short_path(self):
        (self.home / "sentinel").write_text("owned")
        a.teardown("fixture")
        self.assertFalse(self.container.exists())

    def test_a_file_that_stays_open_names_its_holder_after_revit_is_closed(self):
        self.state.update(sessions=["mine"], host=None)
        row = {"launchId": "mine", "state": "Ready", "process": {"pid": 101}}
        answers = [(0, [row]), (0, {"processStop": {"confirmedDead": True}}), (0, [row | {"state": "Stopped"}])]
        journal = str(self.home / "journal.0001.txt")
        locked = PermissionError(13, "in use", journal)
        with patch.object(a, "sdk_call", side_effect=answers), patch.object(a.time, "sleep"), \
                patch.object(a, "holders", return_value="reader.exe (pid 7)", create=True), \
                patch.object(a.shutil, "rmtree", side_effect=locked):
            with self.assertRaises(Exception) as raised:
                a.teardown("fixture")
        receipt = json.loads((a.run_dir("fixture") / "ev/teardown.json").read_text())
        self.assertEqual((receipt["sessionsStopped"], receipt["privateHomeExists"]), (["mine"], True))
        for said in ("No Revit of this run is left open", journal, "reader.exe (pid 7)"):
            self.assertIn(said, str(raised.exception))

    @unittest.skipUnless(os.name == "nt", "Windows refuses to delete an open file")
    def test_windows_names_the_process_that_holds_a_file(self):
        with (self.home / "journal.0001.txt").open("w"), patch.object(a.time, "sleep"):
            with self.assertRaisesRegex(RuntimeError, rf"journal\.0001\.txt.*pid {os.getpid()}\)"):
                a.teardown("fixture")

    @unittest.skipUnless(os.name == "nt", "Windows read-only file deletion")
    def test_read_only_git_pack(self):
        pack = self.home / ".local-state/state/t3-provider-homes/codex/.tmp/plugins/.git/objects/pack"
        pack.mkdir(parents=True)
        index = pack / "pack-fixture.idx"
        index.write_text("owned pack index")
        self.addCleanup(lambda: index.chmod(stat.S_IWRITE) if index.exists() else None)
        index.chmod(stat.S_IREAD)
        a.teardown("fixture")
        self.assertFalse(self.container.exists())

    def test_resolves_before_removal(self):
        self.state["home"] = str(self.container / "unused" / ".." / "Pe.Tools")
        with patch.object(a.shutil, "rmtree", wraps=shutil.rmtree) as remove:
            a.teardown("fixture")
        target = remove.call_args.args[0]
        self.assertNotIn("..", Path(target).parts)
        self.assertTrue(Path(target).is_absolute())
        self.assertFalse(self.container.exists())

    @unittest.skipUnless(os.name == "nt", "Windows UNC spelling")
    def test_unc_extended_spelling(self):
        # Synthetic path contract only; no network share is contacted.
        temp = PureWindowsPath(r"\\server\share\temp")
        home = temp / "pe-accept-fixture" / "Pe.Tools"
        self.state["home"] = str(home)
        with patch.object(a, "Path") as paths, patch.object(a.shutil, "rmtree") as remove:
            paths.return_value.resolve.side_effect = [home, temp]
            paths.return_value.exists.return_value = False
            a.teardown("fixture")
        remove.assert_called_once_with(r"\\?\UNC\server\share\temp\pe-accept-fixture", onexc=a.writable)

    @unittest.skipUnless(os.name == "nt", "Windows long-path filesystem behavior")
    def test_long_recording_paths(self):
        history = (self.home / ".local-state/state/recordings" / ("a" * 64) / ("b" * 64)
                   / ("host-source-" + "c" * 64) / "history")
        paths = []
        for family in ("observations", "points", "read-sets"):
            leaf = history / family / ("d" * 64 + ".json")
            self.assertGreater(len(str(leaf)), 260)
            extended = Path("\\\\?\\" + str(leaf))
            extended.parent.mkdir(parents=True, exist_ok=True)
            extended.write_text("owned long path")
            self.assertEqual(extended.read_text(), "owned long path")
            paths.append(len(str(leaf)))
        print(f"real recording paths: {paths} characters", flush=True)
        a.teardown("fixture")
        self.assertFalse(self.container.exists())

    @unittest.skipUnless(os.name == "nt", "Windows extended temp namespace")
    def test_existing_extended_temp_prefix(self):
        owned = self.container / "pe-accept-namespaced"
        home = owned / "Pe.Tools"
        home.mkdir(parents=True)
        (home / "sentinel").write_text("owned")
        extended = "\\\\?\\" + str(self.container)
        self.state["home"] = "\\\\?\\" + str(home)
        with patch.dict(os.environ, {name: extended for name in ("TMPDIR", "TEMP", "TMP")}):
            with patch.object(tempfile, "tempdir", None):
                self.assertEqual(Path(tempfile.gettempdir()).resolve(), Path(extended).resolve())
                a.teardown("fixture")
        self.assertFalse(owned.exists())

    def test_refused_homes(self):
        cases = {
            "installed": (self.home, "installed", False),
            "keep-home": (self.home, "dev", True),
            "arbitrary-home": (self.container / "arbitrary", "dev", False),
            "not-owned-container": (self.container / "other" / "Pe.Tools", "dev", False),
            "outside-system-temp-parent": (self.container / "nested" / "pe-accept-outside" / "Pe.Tools", "dev", False),
        }
        for label, (home, lane, keep) in cases.items():
            with self.subTest(label=label):
                home.mkdir(parents=True, exist_ok=True)
                sentinel = home / "sentinel"
                sentinel.write_text(label)
                self.state.update(home=str(home), lane=lane)
                os.environ["PE_ACCEPT_KEEP_HOME"] = "1" if keep else "0"
                with patch.object(a.shutil, "rmtree", side_effect=AssertionError("refused home removed")):
                    a.teardown("fixture")
                self.assertEqual(sentinel.read_text(), label)

    def test_non_owned_container_at_exact_temp_parent(self):
        home = self.container / "not-owned" / "Pe.Tools"
        home.mkdir(parents=True)
        sentinel = home / "sentinel"
        sentinel.write_text("not owned")
        self.state["home"] = str(home)
        with patch.object(a.tempfile, "gettempdir", return_value=str(self.container)):
            with patch.object(a.shutil, "rmtree", side_effect=AssertionError("unowned container removed")):
                a.teardown("fixture")
        self.assertEqual(sentinel.read_text(), "not owned")

    @unittest.skipUnless(os.name == "nt", "Windows directory junction behavior")
    def test_junction_preserves_external_sentinel(self):
        import _winapi

        # The external target is outside the deletion container but still inside our own fixture.
        external = self.container / "external"
        external.mkdir()
        sentinel = external / "sentinel"
        sentinel.write_text("external survives")
        owned = self.container / "pe-accept-junction"
        home = owned / "Pe.Tools"
        home.mkdir(parents=True)
        junction = home / "external-junction"
        _winapi.CreateJunction(str(external), str(junction))
        self.assertTrue(junction.is_junction())
        self.assertEqual((junction / "sentinel").read_text(), "external survives")
        self.state["home"] = str(home)
        # Simulate a system-temp root within our fixture so the exact-parent guard still runs.
        with patch.object(a.tempfile, "gettempdir", return_value=str(self.container)):
            self.assertEqual(owned.resolve().parent, Path(tempfile.gettempdir()).resolve())
            a.teardown("fixture")
        self.assertFalse(owned.exists())
        self.assertEqual(sentinel.read_text(), "external survives")

    def test_checkout_residue_ignores_ancestors_and_keeps_unrelated_processes(self):
        checkout = Path("/repo/Pe.Tools")
        parent = os.getppid()
        grandparent = parent + 100000
        leaked = parent + 200000
        rows = [
            {"ProcessId": parent, "ParentProcessId": grandparent, "Name": "python.exe",
             "CommandLine": "python tools/drives/sample.py"},
            {"ProcessId": grandparent, "ParentProcessId": 1, "Name": "python.exe",
             "CommandLine": f"python {checkout}/tools/workstation.py with-sdk-source -- python sample.py"},
            {"ProcessId": leaked, "ParentProcessId": 1, "Name": "node.exe",
             "CommandLine": f"node {checkout}/ts/apps/host/scripts/run-t3-pe.ts"},
        ]
        self.assertEqual([p["ProcessId"] for p in a.checkout_residue(rows, checkout)], [leaked])

    def test_teardown_does_not_wait_on_ancestor_checkout_process(self):
        checkout = Path("/repo/Pe.Tools")
        parent = os.getppid()
        grandparent = parent + 100000
        rows = [
            {"ProcessId": parent, "ParentProcessId": grandparent, "Name": "python.exe", "CommandLine": "python drive.py"},
            {"ProcessId": grandparent, "ParentProcessId": 1, "Name": "python.exe",
             "CommandLine": f"python {checkout}/tools/workstation.py with-sdk-source -- python drive.py"},
        ]
        self.state["checkout"] = str(checkout)
        with patch.object(a, "processes", return_value=rows) as procs:
            a.teardown("fixture")
        # Once in the wait loop (breaks immediately) and once in teardown_receipt.
        self.assertEqual(procs.call_count, 2)


if __name__ == "__main__":
    print(f"{platform.platform()}; Python {sys.version}", flush=True)
    unittest.main(verbosity=2)
