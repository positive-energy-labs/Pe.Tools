"""K6/K7 ratchet for crusade sdk-unwind-20261202.

K6: a consumer never reads an SDK state file. K7: no hand-copied SDK files.
This guard counts the known bypass shapes in tracked Pe.Tools source and the
hand-copied SDK files under vendor/ folders, and fails if either count grows
past the recorded baseline (sdk_state_ratchet.baseline.json, beside this file).

Counting rule (the denominator, stated once):
- Files: `git ls-files` under ts/, dotnet/, tools/, scripts/, build/, eng/
  plus root *.ps1. Test code counts; *.json fixture data and docs do not.
- vendor/ and Vendor/ files are counted only in the vendor inventory
  (files + lines), never as read sites, so nothing is double counted.
- A read site is one line matching at least one category pattern below.
  Patterns name the private layouts themselves (service dir, update sidecars,
  session descriptor, receipt roots), not generic words like "receipt".
- The guard fails on: a new file with read sites, any file's site count above
  its baseline, any category total above baseline, or vendor files/lines above
  baseline. `--require-zero` is the wave-3 form: any site or vendor file fails.

New bypass shapes need a new pattern here plus a baseline that only moves
down. Re-record after a wave deletes sites:  python tools/sdk_state_ratchet.py --update
Check (CI / integrator):                     python tools/sdk_state_ratchet.py
Wave 3 zero guard:                           python tools/sdk_state_ratchet.py --require-zero
"""
import collections
import json
import re
import subprocess
import sys
from pathlib import Path

HERE = Path(__file__).resolve().parent
BASELINE = HERE / "sdk_state_ratchet.baseline.json"
SELF = {"tools/sdk_state_ratchet.py", "tools/test_sdk_state_ratchet.py",
        "tools/sdk_state_ratchet.baseline.json"}
SCAN_ROOTS = ("ts", "dotnet", "tools", "scripts", "build", "eng")
VENDOR_RE = re.compile(r"(^|/)[Vv]endor/")

CATEGORIES = {
    # state/service dir reads, host-source-* globs, the .context credential
    # path helper, pair-file service reads, and the tray's direct parse.
    # The terminator after `service` keeps dict keys like state["serviceBefore"] out.
    "service-files": re.compile(
        r"host-source-|state.{0,14}?service(?=[/\\'\",\])\s]|$)"
        r"|hostContextTokenPath|pair\.serviceFile|ReadAllText\(ServiceFile\)", re.I),
    # update receipt tree and its sidecars (legs, timings, msi log), the SDK
    # installer receipt, and update-timing witness markers beside the service
    # file. `\\?` because PowerShell regexes write timings\.json escaped.
    "update-receipts": re.compile(
        r"receipts[/\\]_update|timings\\?\.json|legs\\?\.jsonl|started\\?\.json|msi\\?\.log"
        r"|\.installer\.json|\.(unpack|renderer|revit)\.json", re.I),
    # session descriptor / private session-registry roots
    "session-descriptor": re.compile(
        r"PE_REVIT_SESSION_DESCRIPTOR|BridgeSessionDescriptor|PE_SESSION_FILES_ROOT|PE_SESSION_REGISTRY_ROOT"),
    # SDK receipt/session roots on disk (receipts, update plans, services)
    "receipt-roots": re.compile(
        r"Pe\.Revit\.Sdk[/\\]sessions|sessions[/\\](receipts|updates|services)|ReceiptDirectories\(\)"),
    # reads that go through the hand-copied vendored client instead of a
    # literal path (K7 deletes the copy; new call sites are growth too)
    "vendored-client-calls": re.compile(
        r"readServiceFile\(|discoverService\(|discoverServiceSync\(|sweepDeadServiceFiles\(|TryDiscover\("),
}


def git_files(root: Path) -> list[str]:
    out = subprocess.run(["git", "ls-files", "--", *SCAN_ROOTS, "*.ps1"],
                         cwd=root, capture_output=True, text=True, check=True).stdout
    return [line.strip() for line in out.splitlines() if line.strip()]


def census(root: Path) -> dict:
    sites: dict[str, int] = {}
    per_category: collections.Counter = collections.Counter()
    vendor_files: list[str] = []
    vendor_lines = 0
    for rel in git_files(root):
        if rel in SELF or rel.endswith((".json", ".md")):
            continue
        path = root / rel
        try:
            text = path.read_text(encoding="utf-8", errors="replace")
        except OSError:
            continue
        if VENDOR_RE.search(rel):
            vendor_files.append(rel)
            vendor_lines += text.count("\n") + 1
            continue
        count = 0
        for line in text.splitlines():
            hit = [name for name, rx in CATEGORIES.items() if rx.search(line)]
            if hit:
                count += 1
                per_category.update(hit)
        if count:
            sites[rel] = count
    return {
        "read_sites_total": sum(sites.values()),
        "read_sites_by_file": dict(sorted(sites.items())),
        "read_sites_by_category": dict(sorted(per_category.items())),
        "vendor_files": sorted(vendor_files),
        "vendor_file_count": len(vendor_files),
        "vendor_lines": vendor_lines,
    }


def violations(current: dict, baseline: dict) -> list[str]:
    bad: list[str] = []
    base_files = baseline.get("read_sites_by_file", {})
    for path, count in current["read_sites_by_file"].items():
        if path not in base_files:
            bad.append(f"new file reads SDK state: {path} ({count} site(s))")
        elif count > base_files[path]:
            bad.append(f"read sites grew in {path}: {base_files[path]} -> {count}")
    for name, count in current["read_sites_by_category"].items():
        allowed = baseline.get("read_sites_by_category", {}).get(name, 0)
        if count > allowed:
            bad.append(f"category {name} grew: {allowed} -> {count}")
    if current["read_sites_total"] > baseline.get("read_sites_total", 0):
        bad.append(f"total read sites grew: {baseline.get('read_sites_total', 0)} -> {current['read_sites_total']}")
    for path in current["vendor_files"]:
        if path not in baseline.get("vendor_files", []):
            bad.append(f"new hand-copied SDK file: {path}")
    if current["vendor_lines"] > baseline.get("vendor_lines", 0):
        bad.append(f"vendor lines grew: {baseline.get('vendor_lines', 0)} -> {current['vendor_lines']}")
    return bad


def main(argv: list[str]) -> int:
    root = Path(subprocess.run(["git", "rev-parse", "--show-toplevel"], cwd=HERE,
                                capture_output=True, text=True, check=True).stdout.strip())
    current = census(root)
    if "--update" in argv:
        BASELINE.write_text(json.dumps(current, indent=1) + "\n", encoding="utf-8")
        print(f"recorded baseline: {current['read_sites_total']} read sites in "
              f"{len(current['read_sites_by_file'])} files; "
              f"{current['vendor_file_count']} vendor files, {current['vendor_lines']} vendor lines")
        return 0
    if "--require-zero" in argv:
        bad = ([f"{p}: {n} read site(s)" for p, n in current["read_sites_by_file"].items()]
               + [f"vendor file remains: {p}" for p in current["vendor_files"]])
    else:
        if not BASELINE.exists():
            print("no baseline recorded; run with --update first")
            return 2
        bad = violations(current, json.loads(BASELINE.read_text(encoding="utf-8")))
    print(f"read sites: {current['read_sites_total']} in {len(current['read_sites_by_file'])} files "
          f"{current['read_sites_by_category']}; vendor: {current['vendor_file_count']} files, "
          f"{current['vendor_lines']} lines")
    if bad:
        print("K6/K7 ratchet FAILED:")
        for line in bad:
            print(f"  - {line}")
        return 1
    print("K6/K7 ratchet ok (no growth)")
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
