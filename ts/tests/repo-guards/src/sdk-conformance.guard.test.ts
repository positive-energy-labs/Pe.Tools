import { productInstallLayout } from "@pe/host-contracts/contracts";
import { execFileSync } from "node:child_process";
import { readdirSync, readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vite-plus/test";

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), "../../../..");

interface ManifestPayload {
  readonly type: string;
  readonly name: string;
  readonly entry?: string;
}

describe("SDK v2 static conformance guards", () => {
  it("Guard A: ProductOpDispatcher sets RequiresFence: true on mutating ops and never falls back to ActiveUIDocument", () => {
    const dispatcherPath = resolve(
      REPO,
      "dotnet/Pe.Revit.Global/Services/Host/ProductOpDispatcher.cs",
    );
    const source = readFileSync(dispatcherPath, "utf8");
    expect(source).not.toMatch(/RequiresFence\s*:\s*false/);
    expect(source).toMatch(/RequiresFence\s*:\s*RequiresFenceFor\(op\)/);
    expect(source).toMatch(/PeErrorCodes\.FenceRequired/);
    expect(source).toMatch(/OutcomeFromScriptNonSuccess/);

    const catalogPath = resolve(REPO, "ts/packages/host-contracts/.cache/ops-catalog.json");
    const catalog = JSON.parse(readFileSync(catalogPath, "utf8")) as {
      readonly operations: ReadonlyArray<{
        readonly key: string;
        readonly effect: string;
        readonly needs: string;
      }>;
    };
    const docMutatingOps = catalog.operations.filter(
      (op) =>
        op.key === "scripting.execute" ||
        op.key === "document.temporary.release" ||
        (op.needs !== "nothing" &&
          (op.effect === "ModelWrite" ||
            op.effect === "SessionWrite" ||
            op.effect === "Navigate" ||
            op.effect === "Handoff")),
    );
    expect(docMutatingOps.length).toBeGreaterThan(5);
    expect(docMutatingOps.some((op) => op.key === "scripting.execute")).toBe(true);
  });

  it("Guard B: product.g.ts install layout matches product.payloads.json and SDK WiX conventions", () => {
    const manifest = JSON.parse(readFileSync(resolve(REPO, "product.payloads.json"), "utf8")) as {
      readonly payloads: ReadonlyArray<ManifestPayload>;
    };
    const expectedLayout: Record<string, string> = {};
    for (const payload of manifest.payloads) {
      const key = `${payload.type}:${payload.name}`;
      if (payload.type === "VersionedApp") {
        expect(payload.entry, `${key} must declare entry`).toBeTruthy();
        expectedLayout[key] = `apps/${payload.name}/${payload.entry}`;
      } else if (payload.type === "Cli") {
        expectedLayout[key] = `cli/${payload.name}/${payload.name}.exe`;
      } else if (payload.type === "PathShim") {
        expectedLayout[key] = `shims/${payload.name}.cmd`;
      }
    }

    expect(productInstallLayout).toEqual(expectedLayout);
    expect(productInstallLayout["PathShim:pea"]).toBe("shims/pea.cmd");
    expect(productInstallLayout["Cli:pe-revit"]).toBe("cli/pe-revit/pe-revit.exe");
    const generatedProduct = readFileSync(
      resolve(REPO, "ts/packages/host-contracts/src/vendor/generated/product.g.ts"),
      "utf8",
    );
    for (const payload of manifest.payloads) {
      expect(generatedProduct).toContain(`name: "${payload.name}"`);
    }
  });

  it("Guard C: every pe-revit command and flag in tools/*.py, tools/release-sandbox/*.ps1, and .github/workflows/*.yml matches real pe-revit CLI grammar", () => {
    const helpCache = new Map<string, string>();
    const readHelp = (tokens: readonly string[]): string => {
      const key = tokens.join(" ");
      const cached = helpCache.get(key);
      if (cached !== undefined) return cached;
      const out = execFileSync("dotnet", ["tool", "run", "pe-revit", "--", ...tokens, "--help"], {
        cwd: REPO,
        encoding: "utf8",
      });
      helpCache.set(key, out);
      return out;
    };

    const parseCommandsAndOptions = (helpText: string) => {
      const commands = new Set<string>();
      const options = new Set<string>();
      let section: "none" | "options" | "commands" = "none";
      for (const line of helpText.split(/\r?\n/)) {
        if (/^Options:\s*$/i.test(line)) {
          section = "options";
          continue;
        }
        if (/^Commands:\s*$/i.test(line)) {
          section = "commands";
          continue;
        }
        if (/^[A-Za-z]+:\s*$/.test(line)) {
          section = "none";
          continue;
        }
        if (section === "commands") {
          const m = /^\s{2}([a-z][a-z0-9-]*)\s{2,}/.exec(line);
          if (m) commands.add(m[1]!);
        } else if (section === "options") {
          for (const opt of line.matchAll(/--[a-z][a-z0-9-]*/g)) {
            options.add(opt[0]);
          }
        }
      }
      return { commands, options };
    };

    const rootGrammar = parseCommandsAndOptions(readHelp([]));
    const subGrammarCache = new Map<string, { commands: Set<string>; options: Set<string> }>();
    const getSubGrammar = (path: readonly string[]) => {
      const key = path.join(" ");
      let g = subGrammarCache.get(key);
      if (!g) {
        g = parseCommandsAndOptions(readHelp(path));
        subGrammarCache.set(key, g);
      }
      return g;
    };

    const targetFiles: string[] = [
      ...readdirSync(resolve(REPO, "tools"))
        .filter((f) => f.endsWith(".py") && !f.startsWith("test_"))
        .map((f) => resolve(REPO, "tools", f)),
      ...readdirSync(resolve(REPO, "tools/drives"))
        .filter((f) => f.endsWith(".py"))
        .map((f) => resolve(REPO, "tools/drives", f)),
      ...readdirSync(resolve(REPO, "tools/release-sandbox"))
        .filter((f) => f.endsWith(".ps1"))
        .map((f) => resolve(REPO, "tools/release-sandbox", f)),
      ...readdirSync(resolve(REPO, ".github/workflows"))
        .filter((f) => f.endsWith(".yml") || f.endsWith(".yaml"))
        .map((f) => resolve(REPO, ".github/workflows", f)),
    ];

    const violations: string[] = [];
    const validateTokens = (rel: string, raw: string, tokens: readonly string[]) => {
      if (!tokens.length) return;
      const verb = tokens[0]!;
      if (verb.startsWith("-")) return;
      if (!rootGrammar.commands.has(verb)) {
        violations.push(`${rel}: unknown pe-revit command '${verb}' in "${raw}"`);
        return;
      }
      const verbGrammar = getSubGrammar([verb]);
      let idx = 1;
      let activeGrammar = verbGrammar;
      if (tokens[1] && !tokens[1].startsWith("-") && verbGrammar.commands.has(tokens[1])) {
        activeGrammar = getSubGrammar([verb, tokens[1]]);
        idx = 2;
      }
      for (let i = idx; i < tokens.length; i++) {
        const tok = tokens[i]!;
        if (!tok.startsWith("--")) continue;
        const flag = tok.split("=")[0]!;
        if (!activeGrammar.options.has(flag) && !rootGrammar.options.has(flag)) {
          violations.push(
            `${rel}: unknown pe-revit option '${flag}' for '${tokens.slice(0, idx).join(" ")}' in "${raw}"`,
          );
        }
      }
    };

    const shellInvokeRegex =
      /(?:dotnet\s+tool\s+run\s+pe-revit\s+--|pe-revit\.exe)\s+([a-z][a-z0-9-]*(?:\s+[a-z][a-z0-9-]*)?(?:\s+--[a-z][a-z0-9-]*(?:\s+[^\s"'`#;&|)]+)?)*)/g;
    const psInvokeSdkRegex = /Invoke-Sdk\s+@\(([^)]+)\)/g;
    const pyArrayInvokeRegex = /"pe-revit"\s*,\s*"--"\s*,\s*([^\])]+)/g;
    const pyDriveSdkRegex = /\bd\.sdk\(\s*['"][^'"]+['"]\s*,\s*([^)]+)\)/g;
    const pyProvePeRevitRegex = /\b_pe_revit\(\s*([^)]+)\)/g;

    for (const file of targetFiles) {
      const content = readFileSync(file, "utf8");
      const rel = file.slice(REPO.length + 1);
      for (const line of content.split(/\r?\n/)) {
        const trimmed = line.trim();
        if (trimmed.startsWith("#")) continue;
        for (const match of line.matchAll(shellInvokeRegex)) {
          const tokens = match[1]!.trim().split(/\s+/).filter(Boolean);
          validateTokens(rel, match[0], tokens);
        }
        for (const match of line.matchAll(psInvokeSdkRegex)) {
          const tokens = [...match[1]!.matchAll(/['"]([^'"]+)['"]/g)].map((m) => m[1]!);
          validateTokens(rel, match[0], tokens);
        }
      }
      for (const match of content.matchAll(pyArrayInvokeRegex)) {
        const tokens = [...match[1]!.matchAll(/['"]([^'"]+)['"]/g)].map((m) => m[1]!);
        validateTokens(rel, match[0].replace(/\s+/g, " ").slice(0, 120), tokens);
      }
      for (const match of content.matchAll(pyDriveSdkRegex)) {
        const tokens = [...match[1]!.matchAll(/['"]([^'"]+)['"]/g)].map((m) => m[1]!);
        validateTokens(rel, match[0].replace(/\s+/g, " ").slice(0, 120), tokens);
      }
      for (const match of content.matchAll(pyProvePeRevitRegex)) {
        const rawArgs = match[1]!;
        if (rawArgs.trimStart().startsWith("*")) continue;
        const tokens = [...rawArgs.matchAll(/['"]([^'"]+)['"]/g)].map((m) => m[1]!);
        validateTokens(rel, match[0].replace(/\s+/g, " ").slice(0, 120), tokens);
      }
    }

    expect(violations).toEqual([]);
  });
});
