"""Regression tests for the formatter operand boundary."""
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest

from format import operands


class FormatterTests(unittest.TestCase):
    def test_empty_list_is_noop_outside_git(self):
        with tempfile.TemporaryDirectory() as temp:
            result = subprocess.run([sys.executable, str(Path(__file__).with_name("format.py")), "vp"], cwd=temp)
        self.assertEqual(0, result.returncode)

    def test_paths_are_bounded_and_directories_require_an_opt_in(self):
        with tempfile.TemporaryDirectory() as temp:
            parent = Path(temp).resolve()
            root = parent / "checkout"
            root.mkdir()
            inside = root / "space name.ts"
            inside.touch()
            outside = parent / "outside.ts"
            outside.touch()
            self.assertEqual([str(inside)], list(operands(root, root, [inside.name], False)))
            self.assertEqual([str(root)], list(operands(root, root, ["."], True)))
            for item in ("/", "/mnt/c", "C:\\", "D:/", "../outside.ts", str(outside), "*.ts", ""):
                with self.subTest(item=item), self.assertRaises((OSError, ValueError)):
                    list(operands(root, root, [item], True))
            with self.assertRaises(ValueError):
                list(operands(root, root, ["."], False))

    @unittest.skipIf(sys.platform == "win32", "Creating symlinks requires Windows developer mode")
    def test_resolves_symlink_before_validation(self):
        with tempfile.TemporaryDirectory() as temp:
            parent = Path(temp).resolve()
            root = parent / "checkout"
            root.mkdir()
            external = parent / "outside.ts"
            external.touch()
            (root / "linked.ts").symlink_to(external)
            with self.assertRaises(ValueError):
                list(operands(root, root, ["linked.ts"], False))


