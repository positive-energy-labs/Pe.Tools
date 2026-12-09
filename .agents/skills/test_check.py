"""Unit tests for personal-infrastructure leak checks in check.py."""
from pathlib import Path
import sys
import tempfile
import unittest

sys.path.insert(0, str(Path(__file__).resolve().parent))
import check  # noqa: E402


class PersonalLeakPatternTests(unittest.TestCase):
    def test_tailnet_hostnames_flagged(self):
        for sample in (
            'https://aperture.tail12345.ts.net/v1/models',
            'box.ts.net',
            'MY-BOX.TAIL99.TS.NET',
        ):
            with self.subTest(sample=sample):
                self.assertIsNotNone(check.PORTABLE_LEAKS.search(sample))
                self.assertIsNotNone(check.PERSONAL_LEAKS.search(sample))

    def test_non_tailnet_domains_not_flagged(self):
        for sample in (
            'https://gateway.example.com/v1/models',
            'example.ts.network',
            'file.ts',
        ):
            with self.subTest(sample=sample):
                self.assertIsNone(check.PORTABLE_LEAKS.search(sample))

    def test_windows_home_paths_flagged(self):
        for sample in (
            'C:/Users/alice/source/repos/Pe.Tools',
            r'C:\Users\alice\Documents\Pe.Tools',
            r'"C:\\Users\\bob\\AppData\\Local"',
            r'd:\users\dev\repo',
        ):
            with self.subTest(sample=sample):
                self.assertIsNotNone(check.PORTABLE_LEAKS.search(sample))
                self.assertIsNotNone(check.PERSONAL_LEAKS.search(sample))

    def test_posix_home_paths_flagged(self):
        for sample in (
            '/home/alice/src/Pe.Tools',
            'cd /home/pe',
            'file:///home/dev/repo',
            '/Users/alice/Projects/Pe.Tools',
            'PATH=/Users/bob/bin',
        ):
            with self.subTest(sample=sample):
                self.assertIsNotNone(check.PORTABLE_LEAKS.search(sample))
                self.assertIsNotNone(check.PERSONAL_LEAKS.search(sample))

    def test_generic_placeholders_and_routes_not_flagged(self):
        for sample in (
            'C:/Users/...',
            r'C:\Users\<user>\AppData\Local',
            '/home/<user>/repo',
            '/Users/...',
            '~/src/Pe.Tools',
            'https://example.com/home/page',
            'src/home/index.ts',
            'GET /users/42',
            'C:/home/Settings/ducts.json',
        ):
            with self.subTest(sample=sample):
                self.assertIsNone(check.PORTABLE_LEAKS.search(sample))

    def test_scan_respects_scope_and_ledger_exemption(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            (root / '.agents' / 'skills' / 'demo').mkdir(parents=True)
            (root / 'docs' / 'adr').mkdir(parents=True)
            (root / 'docs' / 'features' / 'x').mkdir(parents=True)

            (root / 'AGENTS.md').write_text('Use https://gw.tail99.ts.net/v1\n', encoding='utf-8')
            (root / '.agents' / 'skills' / 'demo' / 'SKILL.md').write_text(
                'Repo at /home/alice/repo and /Users/bob/repo\n', encoding='utf-8'
            )
            (root / '.agents' / 'skills' / 'LEDGER.md').write_text(
                'Provenance: https://gw.tail99.ts.net and C:/Users/alice/repo\n', encoding='utf-8'
            )
            (root / '.agents' / 'skills' / 'check.py').write_text(
                'PATTERN = "C:/Users/alice/repo"\n', encoding='utf-8'
            )
            (root / 'docs' / 'adr' / '0099-test.md').write_text(
                'Source: kaitpw. Gateway: https://gw.tail99.ts.net and C:\\Users\\alice\\repo\n',
                encoding='utf-8',
            )
            (root / 'docs' / 'features' / 'x' / 'LEDGER.md').write_text(
                'Provenance: /home/alice/repo and https://gw.tail99.ts.net\n', encoding='utf-8'
            )

            hits = list(check.personal_leaks(str(root)))
            files = {rel for rel, _, _ in hits}
            self.assertEqual(
                files,
                {'AGENTS.md', '.agents/skills/demo/SKILL.md', 'docs/adr/0099-test.md'},
            )
            adr_words = [w for rel, _, w in hits if rel == 'docs/adr/0099-test.md']
            self.assertIn('gw.tail99.ts.net', adr_words)
            self.assertIn('C:\\Users\\alice', adr_words)
            # Historical author attribution in ADRs is not flagged by PORTABLE_LEAKS.
            self.assertNotIn('kaitp', adr_words)


if __name__ == '__main__':
    unittest.main()
