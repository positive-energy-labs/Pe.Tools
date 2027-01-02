"""Unit tests for the release keys the installer payload carries."""
import json
from pathlib import Path
import tempfile
import unittest

from stage_payload import stage_release_keys


class ReleaseKeysTests(unittest.TestCase):
    def test_keys_ship_with_the_build_time(self):
        with tempfile.TemporaryDirectory() as scratch:
            source, output = Path(scratch, "release-keys.json"), Path(scratch, "host")
            output.mkdir()
            source.write_text(json.dumps({"certificates": ["key"]}), encoding="utf-8")
            stage_release_keys(source, output, 1_800_000_000)
            shipped = json.loads((output / source.name).read_text(encoding="utf-8"))
            self.assertEqual(shipped, {"certificates": ["key"], "trustedGenerationFloor": 1_800_000_000})


if __name__ == "__main__":
    unittest.main()
