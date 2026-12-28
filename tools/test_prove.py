"""Unit tests for unified tools/prove.py entry point."""
import hashlib
import json
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch

import prove


class ProveTests(unittest.TestCase):
    def test_build_package_command_uses_canonical_pe_revit_package(self):
        root = Path("/repo")
        cmd = prove.build_package_command(root, "a" * 40, skip_signing=True)
        self.assertEqual(cmd[:5], ["dotnet", "tool", "run", "pe-revit", "--"])
        self.assertEqual(cmd[5], "package")
        self.assertIn("--manifest", cmd)
        self.assertIn("--skip-signing", cmd)
        self.assertNotIn("release", cmd)
        self.assertNotIn("--skip-github", cmd)

    def test_collect_installer_candidate_verifies_receipts_and_writes_sha256sums(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            sha = "1" * 40
            (root / "product.payloads.json").write_text(
                json.dumps({
                    "product": "Pe.Tools",
                    "version": "0.7.54",
                    "release": {"artifacts": ["RevitBundle", "Msi"]},
                }),
                encoding="utf-8",
            )
            rel = root / ".artifacts" / "release"
            rec = root / ".artifacts" / "receipts"
            rel.mkdir(parents=True)
            rec.mkdir(parents=True)

            bundle = rel / "Pe.App-0.7.54.zip"
            bundle.write_bytes(b"bundle-bytes")
            msi = rel / "Pe.Tools-0.7.54.msi"
            msi.write_bytes(b"msi-bytes")

            (rec / "Pe.App-0.7.54.bundle.json").write_text(
                json.dumps({
                    "productKind": "RevitBundle",
                    "releaseVersion": "0.7.54",
                    "sourceRevision": sha,
                    "path": str(bundle),
                    "sha256": hashlib.sha256(b"bundle-bytes").hexdigest(),
                }),
                encoding="utf-8",
            )
            (rec / "Pe.Tools-0.7.54.installer.json").write_text(
                json.dumps({
                    "productKind": "Msi",
                    "releaseVersion": "0.7.54",
                    "sourceRevision": sha,
                    "path": str(msi),
                    "sha256": hashlib.sha256(b"msi-bytes").hexdigest(),
                }),
                encoding="utf-8",
            )

            out = root / ".artifacts" / "installer-candidate"
            prove.collect_installer_candidate(root, sha, out)
            self.assertTrue((out / "Pe.Tools-0.7.54.msi").is_file())
            self.assertTrue((out / "Pe.Tools-0.7.54.installer.json").is_file())
            self.assertTrue((out / "Pe.App-0.7.54.zip").is_file())
            sums = (out / "SHA256SUMS").read_text(encoding="utf-8")
            self.assertIn(f"{hashlib.sha256(b'msi-bytes').hexdigest()}  Pe.Tools-0.7.54.msi", sums)

            msi.write_bytes(b"tampered")
            with self.assertRaises(RuntimeError):
                prove.collect_installer_candidate(root, sha, out)

    def test_win_os_exits_5_off_windows(self):
        with patch.object(prove.os, "name", "posix"):
            self.assertEqual(5, prove.prove_win_os())
            self.assertEqual(5, prove.prove_msi(pack_only=True))
            self.assertEqual(5, prove.prove_revit())

    def test_prove_fast_invokes_builds_python_tests_and_verify_land(self):
        seen = []
        with patch.object(prove, "run_step", side_effect=lambda cmd, **_: seen.append(cmd) or 0):
            rc = prove.prove_fast(verify_only=False)
        self.assertEqual(0, rc)
        self.assertEqual(5, len(seen))
        self.assertIn("Debug.R24", seen[0])
        self.assertIn("Debug.R25", seen[1])
        self.assertIn("Debug.R26", seen[2])
        self.assertIn("unittest", seen[3])
        self.assertEqual(["pnpm", "--dir", "ts", "verify:land"], seen[4])

    def test_prove_only_uses_bundled_sdk_sandbox_without_nuget_cache(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            sha = "2" * 40
            pin = "2.0.0-cleanroom.34"
            (root / "global.json").write_text(
                json.dumps({"msbuild-sdks": {"Pe.Revit.Sdk": pin}}),
                encoding="utf-8",
            )
            (root / "product.payloads.json").write_text(
                json.dumps({
                    "product": "Pe.Tools",
                    "version": "0.7.54",
                    "release": {"artifacts": ["Msi"]},
                }),
                encoding="utf-8",
            )
            nuget = root / "nuget-cache"
            sdk_sandbox = nuget / "pe.revit.sdk" / pin / "tools" / "release-sandbox"
            sdk_sandbox.mkdir(parents=True)
            (sdk_sandbox / "Machine.ps1").write_text("# machine", encoding="utf-8")
            (sdk_sandbox / "sandbox.py").write_text("# sandbox", encoding="utf-8")

            rel = root / ".artifacts" / "release"
            rec = root / ".artifacts" / "receipts"
            rel.mkdir(parents=True)
            rec.mkdir(parents=True)
            msi = rel / "Pe.Tools-0.7.54.msi"
            msi.write_bytes(b"msi-bytes")
            (rec / "Pe.Tools-0.7.54.installer.json").write_text(
                json.dumps({
                    "productKind": "Msi",
                    "releaseVersion": "0.7.54",
                    "sourceRevision": sha,
                    "path": str(msi),
                    "sha256": hashlib.sha256(b"msi-bytes").hexdigest(),
                }),
                encoding="utf-8",
            )

            candidate = root / ".artifacts" / "installer-candidate"
            with patch.dict(prove.os.environ, {"NUGET_PACKAGES": str(nuget), "PE_SDK_RELEASE_SANDBOX": ""}):
                prove.collect_installer_candidate(root, sha, candidate)

            self.assertTrue((candidate / "sdk-release-sandbox" / "Machine.ps1").is_file())
            self.assertTrue((candidate / "sdk-release-sandbox" / "sandbox.py").is_file())

            # Simulate fresh prove runner with zero NuGet cache
            empty_nuget = root / "empty-nuget"
            empty_nuget.mkdir()
            calls = []

            def fake_run_step(cmd, **kwargs):
                calls.append((cmd, kwargs.get("env") or {}))
                return 0

            with (
                patch.object(prove.os, "name", "nt"),
                patch.object(prove, "ROOT", root),
                patch.object(prove, "run_step", side_effect=fake_run_step),
                patch.dict(prove.os.environ, {"NUGET_PACKAGES": str(empty_nuget), "PE_SDK_RELEASE_SANDBOX": "", "CI": "true"}),
            ):
                rc = prove.prove_msi(
                    prove_only=True,
                    candidate_dir=candidate,
                    output_dir=root / "evidence",
                    source_revision=sha,
                )

            self.assertEqual(0, rc)
            self.assertEqual(2, len(calls))
            expected_sandbox = str(candidate / "sdk-release-sandbox")
            self.assertEqual(expected_sandbox, calls[0][1].get("PE_SDK_RELEASE_SANDBOX"))
            self.assertEqual(expected_sandbox, calls[1][1].get("PE_SDK_RELEASE_SANDBOX"))


if __name__ == "__main__":
    unittest.main()
