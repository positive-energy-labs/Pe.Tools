import { describe, expect, it } from "vite-plus/test";
import baseline from "./sdk-state.baseline.json" with { type: "json" };
import { CATEGORIES, census, censusOf, hits, total, violations } from "./sdk-state-census.ts";

// K6/K7 (crusade sdk-unwind-20261202): reads of SDK private state and hand-copied SDK files only
// fall. Delete the read or the copy, then `vp run ratchets:tighten`. Wave 3's end state is zero.
// Exception (2026-12-03): tools/diagnostics/ was re-recorded upward for the SDK's `.legs/` folders and
// MSI log. The export copies SDK files as evidence and never interprets them, so K6's "read typed
// results" doesn't fit it. It still only falls from here; it goes to zero once the SDK has a verb that
// copies its own evidence into a folder (owed to sdk-unwind wave 2), because SDK layout changes keep
// silently breaking a hand-kept file list.
describe("SDK private state and vendored copies", () => {
  // ponytail: reads every repo file; ~1 s warm, 6.8 s seen cold (integrator, 2026-12-02), so it gets
  // the whole-repo guards' own limit instead of the 5 s default. Cache per file stamp if it grows.
  it("do not rise above the baseline", () => {
    const { files, state } = census();
    expect(
      violations(state, baseline, files),
      `${total(state.sites)} sites; the baseline is ${total(baseline.sites)}`,
    ).toEqual([]);
  }, 60_000);

  const base = censusOf({
    "ts/a.ts": 'join(home, "state", "service")\nhost-source-x',
    "ts/vendor/x.ts": "1\n2\n3",
  });

  it("holds every file, category, total and vendor copy, and lets each fall", () => {
    expect(violations(base, base, [])).toEqual([]);
    expect(violations(censusOf({ "ts/a.ts": "host-source-x" }), base, [])).toEqual([]);
    expect(violations(censusOf({ "ts/b.ts": "host-source-x" }), base, [])).toEqual([
      "sites in ts/b.ts: 0 -> 1",
    ]);
    const grown = censusOf({
      "ts/a.ts": "host-source-\nhost-source-\nhost-source-",
      "ts/vendor/x.ts": "1\n2\n3\n4",
      "ts/vendor/y.ts": "1",
    });
    expect(violations(grown, base, [])).toEqual([
      "sites in ts/a.ts: 2 -> 3",
      "category service-files: 2 -> 3",
      "total sites: 2 -> 3",
      "vendor lines in ts/vendor/x.ts: 3 -> 4",
      "vendor lines in ts/vendor/y.ts: 0 -> 1",
    ]);
  });

  it("is red when a vendored copy moves or a retired client returns", () => {
    expect(violations(censusOf({}), base, ["ts/packages/x.ts", "ts/vendor/x.ts"])).toEqual([
      "vendored SDK file outside vendor/: ts/packages/x.ts",
    ]);
    expect(
      violations(
        censusOf({ "ts/packages/host-contracts/src/vendor/pe-service.ts": "1\n2" }),
        base,
        [
          "ts/packages/host-contracts/src/pe-service-host.ts",
          "dotnet/Example/Vendor/PeServiceDiscovery.cs",
        ],
      ),
    ).toEqual([
      "vendor lines in ts/packages/host-contracts/src/vendor/pe-service.ts: 0 -> 2",
      "retired vendored SDK file: ts/packages/host-contracts/src/pe-service-host.ts",
      "retired vendored SDK file: dotnet/Example/Vendor/PeServiceDiscovery.cs",
    ]);
  });

  it("counts every file the repo holds except docs, JSON data and itself", () => {
    const state = censusOf({
      "apps/new-root/x.py": "host-source-",
      "docs/a.md": "host-source-",
      "fixture.json": "host-source-",
      "ts/tests/repo-guards/src/sdk-state-census.ts": "host-source-",
    });
    expect(state.sites).toEqual({ "apps/new-root/x.py": 1 });
  });

  it("matches the known bypass shapes", () => {
    const cases: Record<keyof typeof CATEGORIES, string[]> = {
      "service-files": [
        'const serviceDir = join(home, ".local-state", "state", "service");',
        'for file in folder.glob("host-source-*.json"):',
        'readFileSync(hostContextTokenPath(runtimeRoot(), name), "utf8")',
        "$row = Get-Content $pair.serviceFile | ConvertFrom-Json",
        "using var json = JsonDocument.Parse(File.ReadAllText(ServiceFile));",
        "    service = accept.service(j.state)",
      ],
      "update-receipts": [
        'const p = receiptPath + ".timings.json";',
        "$updates = Join-Path $local 'Pe.Revit.Sdk\\sessions\\receipts\\_update'",
        "'^[a-f0-9-]+[.\\d-]*\\.(?:started)\\.json(?:\\.(?:timings\\.json|legs\\.jsonl))?$'",
        "read(`${serviceFile}.${successor.pid}.unpack.json`, importMarker)",
        '"{Product}.{version}.installer.json"',
      ],
      "session-descriptor": ['Environment.GetEnvironmentVariable("PE_REVIT_SESSION_DESCRIPTOR")'],
      "receipt-roots": [
        "foreach (var dir in SessionFiles.ReceiptDirectories())",
        "Copy-Evidence (Join-Path $sdkRoot 'sessions\\services') 'sdk\\sessions\\services'",
      ],
    };
    for (const [category, lines] of Object.entries(cases))
      for (const line of lines) expect(hits(line), line).toContain(category);
  });

  it("ignores product receipts and dict keys that only look like SDK state", () => {
    expect(hits("var receipts = new List<FamilyFoundryApplyReceipt>();")).toEqual([]);
    expect(hits('prior_host = state["serviceBefore"] or {}')).toEqual([]);
  });
});
