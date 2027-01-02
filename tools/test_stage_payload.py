"""Unit tests for what the installer payload says about its own release publisher."""
import json
from pathlib import Path
import tempfile
import unittest

from stage_payload import stage_publisher_policy


class PublisherPolicyTests(unittest.TestCase):
    def test_policy_ships_with_the_build_time_and_a_removed_policy_does_not_linger(self):
        with tempfile.TemporaryDirectory() as scratch:
            source, output = Path(scratch, "release-publisher-policy.json"), Path(scratch, "host")
            output.mkdir()
            source.write_text(json.dumps({"expectedSubject": "CN=Test", "trustedGenerationFloor": 1}), encoding="utf-8")
            stage_publisher_policy(source, output, 1_800_000_000)
            shipped = json.loads((output / source.name).read_text(encoding="utf-8"))
            self.assertEqual(shipped, {"expectedSubject": "CN=Test", "trustedGenerationFloor": 1_800_000_000})
            source.unlink()
            stage_publisher_policy(source, output, 1_800_000_000)
            self.assertFalse((output / source.name).exists())


if __name__ == "__main__":
    unittest.main()
