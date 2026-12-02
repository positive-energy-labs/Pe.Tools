import unittest

import sdk_state_ratchet as ratchet


def snap(files, categories, vendor_files, vendor_lines):
    return {
        "read_sites_total": sum(files.values()),
        "read_sites_by_file": files,
        "read_sites_by_category": categories,
        "vendor_files": vendor_files,
        "vendor_file_count": len(vendor_files),
        "vendor_lines": vendor_lines,
    }


BASE = snap({"ts/a.ts": 2}, {"service-files": 2}, ["ts/vendor/x.ts"], 10)


class RatchetTests(unittest.TestCase):
    def test_same_counts_pass(self):
        self.assertEqual(ratchet.violations(BASE, BASE), [])

    def test_shrinking_passes(self):
        smaller = snap({"ts/a.ts": 1}, {"service-files": 1}, [], 0)
        self.assertEqual(ratchet.violations(smaller, BASE), [])

    def test_new_file_fails(self):
        grown = snap({"ts/a.ts": 2, "ts/b.ts": 1}, {"service-files": 3}, ["ts/vendor/x.ts"], 10)
        self.assertTrue(any("new file" in v for v in ratchet.violations(grown, BASE)))

    def test_same_total_moved_to_new_file_still_fails(self):
        moved = snap({"ts/b.ts": 2}, {"service-files": 2}, ["ts/vendor/x.ts"], 10)
        self.assertTrue(any("new file" in v for v in ratchet.violations(moved, BASE)))

    def test_per_file_growth_fails(self):
        grown = snap({"ts/a.ts": 3}, {"service-files": 3}, ["ts/vendor/x.ts"], 10)
        self.assertTrue(any("grew in ts/a.ts" in v for v in ratchet.violations(grown, BASE)))

    def test_vendor_growth_fails(self):
        grown = snap({"ts/a.ts": 2}, {"service-files": 2}, ["ts/vendor/x.ts", "ts/vendor/y.ts"], 12)
        bad = ratchet.violations(grown, BASE)
        self.assertTrue(any("hand-copied" in v for v in bad))
        self.assertTrue(any("vendor lines grew" in v for v in bad))

    def test_patterns_hit_known_bypass_shapes(self):
        cases = {
            "service-files": [
                'const serviceDir = join(home, ".local-state", "state", "service");',
                "for file in folder.glob(\"host-source-*.json\"):",
            ],
            "update-receipts": [
                "const p = receiptPath + \".timings.json\";",
                "$updates = Join-Path $local 'Pe.Revit.Sdk\\sessions\\receipts\\_update'",
            ],
            "session-descriptor": [
                'Environment.GetEnvironmentVariable("PE_REVIT_SESSION_DESCRIPTOR")',
            ],
            "receipt-roots": [
                "foreach (var dir in SessionFiles.ReceiptDirectories())",
            ],
        }
        for category, lines in cases.items():
            for line in lines:
                self.assertTrue(ratchet.CATEGORIES[category].search(line), f"{category} missed: {line}")

    def test_patterns_ignore_generic_receipt_words(self):
        line = "var receipts = new List<FamilyFoundryApplyReceipt>();"
        for name, rx in ratchet.CATEGORIES.items():
            self.assertIsNone(rx.search(line), f"{name} false-positive on product receipt")

    def test_patterns_hit_blind_spot_shapes(self):
        cases = {
            "service-files": [
                "readFileSync(hostContextTokenPath(runtimeRoot(), name), \"utf8\")",
                "$row = Get-Content $pair.serviceFile | ConvertFrom-Json",
                "using var json = JsonDocument.Parse(File.ReadAllText(ServiceFile));",
            ],
            "update-receipts": [
                r"'^[a-f0-9-]+[.\d-]*\.(?:started)\.json(?:\.(?:timings\.json|legs\.jsonl))?$'",
                "read(`${serviceFile}.${successor.pid}.unpack.json`, importMarker)",
                '"{Product}.{version}.installer.json"',
            ],
            "receipt-roots": [
                "Copy-Evidence (Join-Path $sdkRoot 'sessions\\services') 'sdk\\sessions\\services'",
            ],
            "vendored-client-calls": [
                "const own = await readServiceFile(appBase, name);",
                "if (!PeServiceDiscovery.TryDiscover(root, out var found)) return null;",
            ],
        }
        for category, lines in cases.items():
            for line in lines:
                self.assertTrue(ratchet.CATEGORIES[category].search(line), f"{category} missed: {line}")

    def test_service_pattern_ignores_dict_keys(self):
        self.assertIsNone(ratchet.CATEGORIES["service-files"].search(
            'prior_host = state["serviceBefore"] or {}'))


if __name__ == "__main__":
    unittest.main()
