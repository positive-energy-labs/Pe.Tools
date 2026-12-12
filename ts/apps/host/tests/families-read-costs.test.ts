import { MAX_COST_FAMILIES, mergeCostFamilies } from "@pe/families-host";
import { describe, expect, test } from "vite-plus/test";

describe("Family Foundry read-costs LRU cap (P-084 / P-093)", () => {
  test("mergeCostFamilies caps stored timings at MAX_COST_FAMILIES and evicts oldest entries in LRU order", () => {
    const prior: Record<string, { ms: number; types: number }> = {};
    for (let i = 0; i < MAX_COST_FAMILIES; i++) {
      prior[`fam-${i}:1`] = { ms: 100 + i, types: 1 };
    }

    // Refresh fam-0:1 (moves it to most-recent) and add two new families (fam-512, fam-513).
    const merged = mergeCostFamilies(prior, {
      "fam-0:1": { ms: 55, types: 1 },
      "fam-512:2": { ms: 200, types: 2 },
      "fam-513:3": { ms: 300, types: 3 },
    });

    const keys = Object.keys(merged);
    expect(keys).toHaveLength(MAX_COST_FAMILIES);
    // fam-1 and fam-2 were the two oldest untouched entries and must be evicted.
    expect(merged["fam-1:1"]).toBeUndefined();
    expect(merged["fam-2:1"]).toBeUndefined();
    // fam-0 was refreshed so it survives at the tail with its updated timing, along with new entries.
    expect(merged["fam-0:1"]).toEqual({ ms: 55, types: 1 });
    expect(merged["fam-3:1"]).toEqual({ ms: 103, types: 1 });
    expect(merged["fam-512:2"]).toEqual({ ms: 200, types: 2 });
    expect(merged["fam-513:3"]).toEqual({ ms: 300, types: 3 });
  });
});
