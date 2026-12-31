import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { describe, expect, test } from "vite-plus/test";
import {
  checkCSharpMonotonicStability,
  estimateTokens,
  extractCSharpProjects,
  extractSkills,
  extractTsModule,
  runExtractor,
  SDK_CLIENT_ROLES,
} from "../../../scripts/extract-api-index.ts";

const repoRoot = resolve(import.meta.dirname, "../../../..");

describe("compiler API index extractor", () => {
  test("TS enforces opt-in visibility, 3 mechanical tiers, package-root IDs, and monotonic stability", () => {
    const dir = mkdtempSync(join(tmpdir(), "api-index-ts-"));
    try {
      const file = join(dir, "index.ts");
      writeFileSync(
        file,
        [
          "/** @summary Stable core value. @stability stable */",
          "export interface StablePayload { value: number }",
          "",
          "/** @summary Beta helper type. @stability beta @diagnosticId PE_BETA_DEMO */",
          "export interface BetaPayload { draft: string }",
          "",
          "/** @summary Alpha helper type. @stability alpha @diagnosticId PE_ALPHA_DEMO */",
          "export interface AlphaPayload { experiment: boolean }",
          "",
          "/** @summary Explicitly hidden internal. @stability hidden */",
          "export interface HiddenSecret { raw: string }",
          "",
          "export function unmarkedHelper(): number { return 2; }",
          "",
          "/** @summary Stable function referencing lower-stability types. @stability stable */",
          "export function badStable(b: BetaPayload, a: AlphaPayload): HiddenSecret {",
          "  const n = unmarkedHelper();",
          "  return { raw: `${b.draft}:${a.experiment}:${n}` };",
          "}",
          "",
          "/** @summary Beta function referencing alpha type. @stability beta */",
          "export function badBeta(a: AlphaPayload): StablePayload {",
          "  return { value: a.experiment ? 1 : 0 };",
          "}",
          "",
          "/** @summary Beta function referencing stable only. @stability beta @diagnosticId PE_BETA_DEMO */",
          "export function goodBeta(p: StablePayload): StablePayload {",
          "  return { value: p.value + 1 };",
          "}",
        ].join("\n"),
      );

      const res = extractTsModule(dir, file, "@pe/demo", "demo", "demo");
      const ids = res.symbols.map((s) => s.id);
      expect(ids).toContain("ts:@pe/demo#StablePayload");
      expect(ids).toContain("ts:@pe/demo#BetaPayload");
      expect(ids).toContain("ts:@pe/demo#AlphaPayload");
      expect(ids).toContain("ts:@pe/demo#goodBeta");
      expect(ids).not.toContain("ts:@pe/demo#HiddenSecret");
      expect(ids).not.toContain("ts:@pe/demo#unmarkedHelper");
      expect(res.excludedHiddenCount).toBe(2);

      const betaSym = res.symbols.find((s) => s.id === "ts:@pe/demo#BetaPayload");
      expect(betaSym?.stability).toBe("experimental");
      expect(betaSym?.experimentalFlavor).toBe("beta");
      expect(betaSym?.diagnosticId).toBe("PE_BETA_DEMO");

      const alphaSym = res.symbols.find((s) => s.id === "ts:@pe/demo#AlphaPayload");
      expect(alphaSym?.stability).toBe("experimental");
      expect(alphaSym?.experimentalFlavor).toBe("alpha");
      expect(alphaSym?.diagnosticId).toBe("PE_ALPHA_DEMO");

      const badStableTargets = new Set(
        res.violations
          .filter((v) => v.from === "ts:@pe/demo#badStable")
          .map((v) => `${v.to}:${v.toStability}${v.toFlavor ? `:${v.toFlavor}` : ""}`),
      );
      expect(badStableTargets.has("ts:@pe/demo#BetaPayload:experimental:beta")).toBe(true);
      expect(badStableTargets.has("ts:@pe/demo#AlphaPayload:experimental:alpha")).toBe(true);
      expect(badStableTargets.has("ts:@pe/demo#HiddenSecret:hidden")).toBe(true);
      expect(badStableTargets.has("ts:@pe/demo#unmarkedHelper:hidden")).toBe(true);

      const badBetaTargets = new Set(
        res.violations.filter((v) => v.from === "ts:@pe/demo#badBeta").map((v) => v.to),
      );
      expect(badBetaTargets.has("ts:@pe/demo#AlphaPayload")).toBe(true);

      expect(res.violations.filter((v) => v.from === "ts:@pe/demo#goodBeta")).toEqual([]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("C# source-reading extracts without XML files, merges overloads, and enforces monotonic stability", () => {
    const dir = mkdtempSync(join(tmpdir(), "api-index-cs-"));
    try {
      const projDir = join(dir, "dotnet/Pe.Demo");
      mkdirSync(projDir, { recursive: true });
      writeFileSync(join(projDir, "Pe.Demo.csproj"), '<Project Sdk="PeSdk"></Project>\n');
      writeFileSync(
        join(projDir, "Sample.cs"),
        [
          "using System.Diagnostics.CodeAnalysis;",
          "namespace Pe.Demo;",
          "",
          "/// <summary>Stable box.</summary>",
          "/// <stability>stable</stability>",
          "public readonly record struct StableBox(double X);",
          "",
          "/// <summary>Beta draft.</summary>",
          '[Experimental("PE_BETA_DEMO")]',
          "public readonly record struct BetaDraft(double X);",
          "",
          "/// <summary>Alpha draft.</summary>",
          '[Experimental("PE_ALPHA_DEMO")]',
          "public readonly record struct AlphaDraft(double X);",
          "",
          "public readonly record struct UnmarkedInternal(double X);",
          "",
          "public static class Ops {",
          "    /// <summary>Overload one.</summary>",
          "    /// <stability>stable</stability>",
          "    public static StableBox Combine(StableBox a, StableBox b) => new(a.X + b.X);",
          "",
          "    /// <summary>Overload two.</summary>",
          "    /// <stability>stable</stability>",
          "    public static StableBox Combine(StableBox a, double offset) => new(a.X + offset);",
          "",
          "    /// <summary>Bad stable referencing beta and unmarked.</summary>",
          "    /// <stability>stable</stability>",
          "    public static BetaDraft BadStable(UnmarkedInternal u) => new(u.X);",
          "",
          "    /// <summary>Good beta referencing stable.</summary>",
          '    [Experimental("PE_BETA_DEMO")]',
          "    public static StableBox GoodBeta(StableBox b) => b;",
          "",
          "    /// <summary>Bad beta referencing alpha.</summary>",
          '    [Experimental("PE_BETA_DEMO")]',
          "    public static AlphaDraft BadBeta(StableBox b) => new(b.X);",
          "",
          "    public static int UnmarkedHelper() => 1;",
          "}",
        ].join("\n"),
      );

      const cs = extractCSharpProjects(dir);
      const violations = checkCSharpMonotonicStability(
        cs.typesByFqn,
        cs.typesBySimpleName,
        cs.memberChecks,
      );

      const ids = cs.symbols.map((s) => s.id);
      expect(ids).toContain("cs:Pe.Demo.StableBox");
      expect(ids).toContain("cs:Pe.Demo.BetaDraft");
      expect(ids).toContain("cs:Pe.Demo.AlphaDraft");
      expect(ids).toContain("cs:Pe.Demo.Ops.Combine");
      expect(ids).toContain("cs:Pe.Demo.Ops.GoodBeta");
      expect(ids).not.toContain("cs:Pe.Demo.UnmarkedInternal");
      expect(ids).not.toContain("cs:Pe.Demo.Ops.UnmarkedHelper");
      expect(cs.excludedHiddenCount).toBeGreaterThanOrEqual(2);

      const combine = cs.symbols.find((s) => s.id === "cs:Pe.Demo.Ops.Combine");
      expect(combine?.signatures?.length).toBe(2);

      const goodBeta = cs.symbols.find((s) => s.id === "cs:Pe.Demo.Ops.GoodBeta");
      expect(goodBeta?.stability).toBe("experimental");
      expect(goodBeta?.experimentalFlavor).toBe("beta");
      expect(goodBeta?.diagnosticId).toBe("PE_BETA_DEMO");

      expect(
        violations.some(
          (v) =>
            v.from === "cs:Pe.Demo.Ops.BadStable" &&
            v.to === "cs:Pe.Demo.BetaDraft" &&
            v.toStability === "experimental" &&
            v.toFlavor === "beta",
        ),
      ).toBe(true);
      expect(
        violations.some(
          (v) =>
            v.from === "cs:Pe.Demo.Ops.BadStable" &&
            v.to === "cs:Pe.Demo.UnmarkedInternal" &&
            v.toStability === "hidden",
        ),
      ).toBe(true);
      expect(
        violations.some(
          (v) =>
            v.from === "cs:Pe.Demo.Ops.BadBeta" &&
            v.to === "cs:Pe.Demo.AlphaDraft" &&
            v.toFlavor === "alpha",
        ),
      ).toBe(true);
      expect(violations.filter((v) => v.from === "cs:Pe.Demo.Ops.GoodBeta")).toEqual([]);
      expect(violations.filter((v) => v.from === "cs:Pe.Demo.Ops.Combine")).toEqual([]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("handles both 5-package and 15-package TS product layouts and SKILL.md frontmatter", () => {
    const dir = mkdtempSync(join(tmpdir(), "api-index-layout-"));
    try {
      mkdirSync(join(dir, "ts/products/ducts/src"), { recursive: true });
      writeFileSync(
        join(dir, "ts/products/ducts/package.json"),
        JSON.stringify({ name: "@pe/ducts", exports: { ".": "./src/index.ts" } }),
      );
      writeFileSync(
        join(dir, "ts/products/ducts/src/index.ts"),
        [
          "/** @summary Solves straight duct loss. @stability stable @finds duct loss */",
          "export function solve(cfm: number): number { return cfm * 0.01; }",
        ].join("\n"),
      );

      mkdirSync(join(dir, "ts/products/rooms/domain/src"), { recursive: true });
      writeFileSync(
        join(dir, "ts/products/rooms/domain/package.json"),
        JSON.stringify({ name: "@pe/rooms-domain", exports: { ".": "./src/index.ts" } }),
      );
      writeFileSync(
        join(dir, "ts/products/rooms/domain/src/index.ts"),
        [
          "/** @summary Computes floor area. @stability beta */",
          "export function roomArea(w: number, h: number): number { return w * h; }",
        ].join("\n"),
      );

      mkdirSync(join(dir, "ts/products/ducts/skills/heal"), { recursive: true });
      writeFileSync(
        join(dir, "ts/products/ducts/skills/heal/SKILL.md"),
        [
          "---",
          "name: heal",
          "family: ducts",
          "description: Repairs disconnected duct ends.",
          "finds: heal ducts, cap duct",
          "stability: beta",
          "---",
          "# Heal",
        ].join("\n"),
      );
      mkdirSync(join(dir, "ts/products/loads/skills/manual-j"), { recursive: true });
      writeFileSync(
        join(dir, "ts/products/loads/skills/manual-j/SKILL.md"),
        [
          "---",
          "name: manual-j",
          "family: loads",
          "description: Hidden draft skill.",
          "stability: hidden",
          "---",
        ].join("\n"),
      );

      const extracted = runExtractor(dir);
      const ids = extracted.output.symbols.map((s) => s.id);
      expect(ids).toContain("ts:@pe/ducts#solve");
      expect(ids).toContain("ts:@pe/rooms-domain#roomArea");
      expect(ids).toContain("skill:ducts/heal");
      expect(ids).not.toContain("skill:loads/manual-j");
      expect(extracted.output.violations).toEqual([]);

      const skillsOnly = extractSkills(dir);
      expect(skillsOnly.symbols.map((s) => s.id)).toEqual(["skill:ducts/heal"]);
      expect(skillsOnly.excludedHiddenCount).toBe(1);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("real repository index is clean, enforces hidden stripping, inlines Pe.Space DTOs, and keeps all 6 SDK role cards within 700-1200 tokens", () => {
    const { output, cards, capabilityIdsDts } = runExtractor(repoRoot);

    expect(output.schemaVersion).toBe(1);
    expect(output.commit).toMatch(/^[0-9a-f]{40}$/);
    expect(output.violations).toEqual([]);
    expect(output.symbols.every((s) => (s.stability as string) !== "hidden")).toBe(true);
    expect(output.excludedHiddenCount.csharp).toBeGreaterThan(1000);
    expect(output.excludedHiddenCount.ts).toBeGreaterThan(1000);
    expect(output.excludedHiddenCount.sdkClient).toBeGreaterThanOrEqual(20);

    const spaceCard = cards["pe-space"];
    expect(spaceCard).toBeDefined();
    expect(spaceCard).toContain("using Pe.Space;");
    expect(spaceCard).toContain("using Pe.Shared.RevitData.Space;");
    expect(spaceCard).toContain("cs:Pe.Space.SweepPath.Nearest");
    expect(spaceCard).toContain("cs:Pe.Space.SpatialBounds.Contains");
    expect(spaceCard).toContain("record struct Aabb(");
    expect(spaceCard).toContain("record struct Vec3(");
    expect(spaceCard).not.toContain("BoundedTriangleCache");
    const rayHitLine = spaceCard.split("\n").find((l) => l.includes("record struct RayHit("));
    expect(rayHitLine).toBeDefined();
    expect(rayHitLine).toContain("`record struct RayHit(int Prim, double DistanceFt, double Z)`");
    expect(rayHitLine).not.toContain("VerticalProbe");
    expect(rayHitLine).not.toContain("///");

    const ductsCard = cards["ducts"];
    expect(ductsCard).toBeDefined();
    expect(ductsCard).toContain('from "@pe/ducts"');
    expect(ductsCard).toContain("friction(section: Section");
    expect(ductsCard).toContain("rectSection(wIn: number, hIn: number): Section");
    expect(ductsCard).toContain("roundSection(dIn: number): Section");
    expect(ductsCard).toContain("darcyLoss(");
    expect(ductsCard).toContain("altshulTsalFriction(");
    expect(ductsCard).toContain("GALVANIZED_STEEL_ROUGHNESS");
    expect(ductsCard).toContain("interface Section { areaFt2: number; dhIn: number }");
    const ductIds = new Set(output.symbols.filter((s) => s.card === "ducts").map((s) => s.id));
    for (const id of [
      "ts:@pe/ducts#solve",
      "ts:@pe/ducts#friction",
      "ts:@pe/ducts#rectSection",
      "ts:@pe/ducts#roundSection",
      "ts:@pe/ducts#darcyLoss",
      "ts:@pe/ducts#altshulTsalFriction",
      "ts:@pe/ducts#GALVANIZED_STEEL_ROUGHNESS",
    ]) {
      expect(ductIds.has(id), `missing ${id}`).toBe(true);
    }
    const ductFinds = output.symbols
      .filter((s) => s.card === "ducts")
      .flatMap((s) => [s.name, s.summary, ...s.finds])
      .join(" ")
      .toLowerCase();
    for (const term of ["pressure drop", "rectangular", "duct", "cfm", "galvanized"]) {
      expect(ductFinds).toContain(term);
    }

    for (const role of SDK_CLIENT_ROLES) {
      const card = cards[role.id];
      expect(card, `missing SDK role card ${role.id}`).toBeDefined();
      const tokens = estimateTokens(card);
      expect(tokens, `${role.id} expected 700..1200 tokens, got ${tokens}`).toBeGreaterThanOrEqual(
        700,
      );
      expect(tokens, `${role.id} expected 700..1200 tokens, got ${tokens}`).toBeLessThanOrEqual(
        1200,
      );
    }

    const allIds = new Set(output.symbols.map((s) => s.id));
    for (const hiddenMethod of [
      "sendRpc",
      "sendRawRpc",
      "hotReloadSession",
      "checkUpdate",
      "applyUpdate",
      "rehearseRun",
      "runTests",
      "planSession",
    ]) {
      expect(allIds.has(`ts:@positive-energy/sdk-client#RevitAgentClient.${hiddenMethod}`)).toBe(
        false,
      );
    }

    expect(capabilityIdsDts).toContain("export type IndexedCapabilityId =");
    expect(capabilityIdsDts).toContain('"cs:Pe.Space.SweepPath.Nearest"');
    expect(capabilityIdsDts).toContain(
      '"ts:@positive-energy/sdk-client#RevitAgentClient.listSessions"',
    );
  });
});
