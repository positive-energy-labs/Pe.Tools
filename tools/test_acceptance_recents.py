import json
import subprocess
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

import acceptance


class IsolatedRecentsTest(unittest.TestCase):
    def test_recent_listing_and_missing_title_stay_out_of_the_sdk(self):
        with tempfile.TemporaryDirectory(prefix="pe-acceptance-recents-") as directory:
            home = Path(directory)
            recents = home / "Revit" / "recents.json"
            recents.parent.mkdir()
            model = str(home / "Fixture.rvt")
            recents.write_text(json.dumps([{
                "title": "Fixture", "path": model, "isCloud": False, "region": None,
                "projectGuid": None, "modelGuid": None, "year": 2025, "savedYear": 2025, "rank": 1,
            }]), encoding="utf-8")
            (home / "ev").mkdir()
            sdk_calls = []
            run = subprocess.run

            def run_with_sdk_stub(argv, **options):
                if argv[0] == "node":
                    return run(argv, **options)
                sdk_calls.append(argv)
                return subprocess.CompletedProcess(
                    argv, 0, b'{"exitCode":0,"result":{"state":"ok"}}', b"",
                )

            state = {"lane": "dev", "home": directory}
            with (patch.object(acceptance, "load", return_value=state),
                  patch.object(acceptance, "run_dir", return_value=home),
                  patch.object(acceptance.subprocess, "run", side_effect=run_with_sdk_stub)):
                with self.subTest("listing"):
                    listed = acceptance.sdk("fixture", "recents", ["doc", "list", "--recent"])
                    self.assertEqual(sdk_calls, [])
                    self.assertEqual([row["path"] for row in listed["result"]["recents"]], [model])
                sdk_calls.clear()
                with self.subTest("missing title"):
                    with self.assertRaisesRegex(ValueError, "No recent document"):
                        acceptance.sdk("fixture", "foreign", ["doc", "open", "--id", "4242", "recent:Foreign"])
                    self.assertEqual(sdk_calls, [])
                sdk_calls.clear()
                acceptance.sdk("fixture", "known", ["doc", "open", "recent:Fixture"])
                self.assertIn(model, sdk_calls[0])
                self.assertEqual(sdk_calls[0][-1], "--json")
                self.assertIn("--state-root", sdk_calls[0])


if __name__ == "__main__":
    unittest.main()
