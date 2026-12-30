import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { basename, dirname, join, relative, resolve } from "node:path";
import { performance } from "node:perf_hooks";
import ts from "typescript";

export type StabilityTier = "hidden" | "experimental" | "stable";
export type IndexedStabilityTier = Exclude<StabilityTier, "hidden">;
export type ExperimentalFlavor = "alpha" | "beta";
export type SymbolLanguage = "csharp" | "ts" | "sdk-client" | "skill";
export type SymbolKind = "type" | "method" | "function" | "const" | "property" | "skill";

export interface StabilitySpec {
  stability: StabilityTier;
  experimentalFlavor?: ExperimentalFlavor;
  diagnosticId?: string;
}

export interface SymbolEntry {
  id: string;
  family: string;
  card: string;
  lang: SymbolLanguage;
  kind: SymbolKind;
  name: string;
  signature: string;
  signatures?: string[];
  summary: string;
  finds: string[];
  example?: string;
  stability: IndexedStabilityTier;
  experimentalFlavor?: ExperimentalFlavor;
  diagnosticId?: string;
  namespace?: string;
  packageName?: string;
  referencedTypes?: string[];
  source: string;
}

export interface StabilityViolation {
  from: string;
  fromStability: StabilityTier;
  fromFlavor?: ExperimentalFlavor;
  to: string;
  toStability: StabilityTier;
  toFlavor?: ExperimentalFlavor;
  reason: string;
  source: string;
}

export interface CardSummary {
  id: string;
  title: string;
  file: string;
  lang: SymbolLanguage;
  bytes: number;
  estTokens: number;
  symbolCount: number;
  symbolIds: string[];
}

export interface ApiIndexOutput {
  schemaVersion: 1;
  commit: string;
  generatedAt: string;
  canonicalIdSpec: {
    csharp: string;
    ts: string;
    sdkClient: string;
    skill: string;
    page: string;
    pod: string;
  };
  symbols: SymbolEntry[];
  cards: CardSummary[];
  excludedHiddenCount: {
    csharp: number;
    ts: number;
    sdkClient: number;
    skills: number;
    total: number;
  };
  violations: StabilityViolation[];
  timingsMs: {
    csharp: number;
    ts: number;
    sdkClient: number;
    skills: number;
    stabilityGraph: number;
    render: number;
    total: number;
  };
}

export interface ExtractResult {
  output: ApiIndexOutput;
  mapText: string;
  cards: Record<string, string>;
  capabilityIdsDts: string;
}

export const CANONICAL_ID_SPEC = {
  csharp: "cs:<Namespace>.<Type>[.<Member>] (no arity; overloads share one ID)",
  ts: "ts:<packageName>#<exportName> (package root only)",
  sdkClient: "ts:@positive-energy/sdk-client#RevitAgentClient.<method>",
  skill: "skill:<family>/<name>",
  page: "page:<family>/<name>",
  pod: "pod:<path>",
} as const;

export function stabilityRank(stability: StabilityTier, flavor?: ExperimentalFlavor): number {
  if (stability === "hidden") return 0;
  if (stability === "experimental") return flavor === "beta" ? 2 : 1;
  return 3;
}

export function parseStabilityTag(rawStability?: string, rawDiagnosticId?: string): StabilitySpec {
  if (rawDiagnosticId) {
    const trimmedId = rawDiagnosticId.trim();
    if (/^PE_ALPHA_[A-Z0-9_]+$/.test(trimmedId)) {
      return {
        stability: "experimental",
        experimentalFlavor: "alpha",
        diagnosticId: trimmedId,
      };
    }
    if (/^PE_BETA_[A-Z0-9_]+$/.test(trimmedId)) {
      return {
        stability: "experimental",
        experimentalFlavor: "beta",
        diagnosticId: trimmedId,
      };
    }
  }
  const normalized = (rawStability ?? "").trim().toLowerCase();
  if (normalized === "stable") return { stability: "stable" };
  if (normalized === "beta") {
    return {
      stability: "experimental",
      experimentalFlavor: "beta",
      ...(rawDiagnosticId ? { diagnosticId: rawDiagnosticId.trim() } : {}),
    };
  }
  if (normalized === "alpha") {
    return {
      stability: "experimental",
      experimentalFlavor: "alpha",
      ...(rawDiagnosticId ? { diagnosticId: rawDiagnosticId.trim() } : {}),
    };
  }
  if (normalized === "experimental") {
    return {
      stability: "experimental",
      experimentalFlavor: "beta",
      ...(rawDiagnosticId ? { diagnosticId: rawDiagnosticId.trim() } : {}),
    };
  }
  return { stability: "hidden" };
}

export function estimateTokens(text: string): number {
  return Math.ceil(text.length / 4);
}

function walkFiles(
  dir: string,
  predicate: (fullPath: string) => boolean,
  skipDirs: ReadonlySet<string> = DEFAULT_SKIP_DIRS,
): string[] {
  if (!existsSync(dir)) return [];
  const out: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      if (skipDirs.has(entry.name)) continue;
      out.push(...walkFiles(full, predicate, skipDirs));
    } else if (entry.isFile() && predicate(full)) {
      out.push(full);
    }
  }
  return out;
}

const DEFAULT_SKIP_DIRS = new Set([
  "bin",
  "obj",
  "node_modules",
  "dist",
  "dist-installed",
  ".git",
  ".generated",
  ".artifacts",
]);

function normalizePath(p: string): string {
  return p.replaceAll("\\", "/");
}

function decodeXml(value: string): string {
  return value
    .replaceAll("&lt;", "<")
    .replaceAll("&gt;", ">")
    .replaceAll("&amp;", "&")
    .replaceAll("&quot;", '"')
    .replace(/\s+/g, " ")
    .trim();
}

function xmlTag(block: string, tag: string): string | undefined {
  const match = new RegExp(`<${tag}>([\\s\\S]*?)</${tag}>`, "i").exec(block);
  return match ? decodeXml(match[1]) : undefined;
}

const CSHARP_BUILTIN_IDENTIFIERS = new Set([
  "Action",
  "Array",
  "Boolean",
  "Byte",
  "CancellationToken",
  "Char",
  "DateTime",
  "DateTimeOffset",
  "Decimal",
  "Dictionary",
  "Double",
  "Enum",
  "Exception",
  "Func",
  "Guid",
  "HashSet",
  "ICollection",
  "IDictionary",
  "IDisposable",
  "IEnumerable",
  "IEquatable",
  "IList",
  "IReadOnlyCollection",
  "IReadOnlyDictionary",
  "IReadOnlyList",
  "IReadOnlySet",
  "Int16",
  "Int32",
  "Int64",
  "KeyValuePair",
  "List",
  "Memory",
  "Nullable",
  "Object",
  "ReadOnlyMemory",
  "ReadOnlySpan",
  "SByte",
  "Single",
  "Span",
  "Stream",
  "String",
  "Task",
  "TimeSpan",
  "Type",
  "UInt16",
  "UInt32",
  "UInt64",
  "Uri",
  "ValueTask",
  "Vector2",
  "Vector3",
  "Vector4",
]);

interface CsTypeDecl {
  fqn: string;
  simpleName: string;
  namespace: string;
  typeKind: string;
  typeParams: string;
  header: string;
  shape: string;
  stability: StabilitySpec;
  referencedTypes: string[];
  usings: string[];
  source: string;
  indexed: boolean;
}

interface CsMemberRefCheck {
  symbolId: string;
  stability: StabilitySpec;
  namespace: string;
  usings: string[];
  referencedTypes: string[];
  source: string;
}

function stripCsStringsAndCommentsForBraces(line: string): string {
  let out = "";
  let i = 0;
  let inString = false;
  let inChar = false;
  while (i < line.length) {
    const ch = line[i];
    const next = line[i + 1];
    if (!inString && !inChar && ch === "/" && next === "/") break;
    if (!inString && !inChar && ch === "/" && next === "*") {
      const end = line.indexOf("*/", i + 2);
      if (end < 0) break;
      i = end + 2;
      continue;
    }
    if (!inChar && ch === '"') {
      inString = !inString;
      i++;
      continue;
    }
    if (!inString && ch === "'") {
      inChar = !inChar;
      i++;
      continue;
    }
    if ((inString || inChar) && ch === "\\") {
      i += 2;
      continue;
    }
    if (!inString && !inChar) out += ch;
    i++;
  }
  return out;
}

function countBraceDelta(line: string): number {
  const clean = stripCsStringsAndCommentsForBraces(line);
  let delta = 0;
  for (const ch of clean) {
    if (ch === "{") delta++;
    else if (ch === "}") delta--;
  }
  return delta;
}

function extractLeadingCsMetadata(
  lines: string[],
  declLineIdx: number,
): {
  summary?: string;
  finds: string[];
  example?: string;
  stability: StabilitySpec;
} {
  const docLines: string[] = [];
  let diagnosticId: string | undefined;
  let insideAttributeBlock = false;
  let attrParenDepth = 0;

  for (let k = declLineIdx - 1; k >= 0; k--) {
    const t = lines[k].trim();
    if (t === "") continue;
    if (t.startsWith("///")) {
      docLines.unshift(t.slice(3).trim());
      continue;
    }
    const expMatch =
      /\[(?:System\.Diagnostics\.CodeAnalysis\.)?Experimental\(\s*"([^"]+)"\s*\)/.exec(t);
    if (expMatch) {
      diagnosticId = expMatch[1];
      continue;
    }
    if (t.startsWith("[")) {
      insideAttributeBlock = false;
      continue;
    }
    if (t.endsWith("]") || t.endsWith(")]") || insideAttributeBlock) {
      insideAttributeBlock = true;
      for (const ch of t) {
        if (ch === "(") attrParenDepth--;
        else if (ch === ")") attrParenDepth++;
      }
      if (t.startsWith("[") && attrParenDepth <= 0) insideAttributeBlock = false;
      continue;
    }
    break;
  }

  const docBlock = docLines.join("\n");
  const summary = xmlTag(docBlock, "summary");
  const findsRaw = xmlTag(docBlock, "finds") ?? "";
  const finds = findsRaw
    ? findsRaw
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean)
    : [];
  const example = xmlTag(docBlock, "example");
  const stabilityTag = xmlTag(docBlock, "stability");
  const stability = parseStabilityTag(stabilityTag, diagnosticId);
  return { summary, finds, example, stability };
}

function collectParenStatement(lines: string[], startIdx: number, maxLines = 18): string {
  let acc = lines[startIdx].trim();
  let depth = 0;
  let sawOpen = false;
  for (let offset = 0; offset < maxLines && startIdx + offset < lines.length; offset++) {
    const chunk = offset === 0 ? acc : lines[startIdx + offset].trim();
    if (offset > 0) acc += " " + chunk;
    for (const ch of stripCsStringsAndCommentsForBraces(chunk)) {
      if (ch === "(") {
        depth++;
        sawOpen = true;
      } else if (ch === ")") {
        depth--;
      }
    }
    if (sawOpen && depth <= 0) {
      if (
        startIdx + offset + 1 < lines.length &&
        /^\s*where\s+\w+\s*:/.test(lines[startIdx + offset + 1])
      ) {
        acc += " " + lines[startIdx + offset + 1].trim();
      }
      break;
    }
  }
  return acc;
}

function extractTypeIdentifiers(fragment: string, genericParams: ReadonlySet<string>): string[] {
  const cleaned = fragment.replace(/\[[^\]]*\]/g, " ").replace(/"[^"]*"/g, " ");
  const out = new Set<string>();
  for (const match of cleaned.matchAll(/\b([A-Z][A-Za-z0-9_]*)\b/g)) {
    const name = match[1];
    if (genericParams.has(name) || CSHARP_BUILTIN_IDENTIFIERS.has(name)) continue;
    out.add(name);
  }
  return [...out];
}

function parseGenericParamNames(typeParamsRaw?: string): Set<string> {
  const set = new Set<string>();
  if (!typeParamsRaw) return set;
  for (const part of typeParamsRaw.replace(/^<|>$/g, "").split(",")) {
    const trimmed = part.trim().replace(/^(?:in|out)\s+/, "");
    if (trimmed) set.add(trimmed);
  }
  return set;
}

function cleanAttributeAnnotations(sig: string): string {
  return sig
    .replace(/\[(?:property:\s*)?[^\]]+\]\s*/g, "")
    .replace(/\s+/g, " ")
    .replace(/\(\s+/g, "(")
    .replace(/\s+\)/g, ")")
    .trim();
}

function extractCsTypeShape(
  lines: string[],
  startIdx: number,
  typeKind: string,
  typeName: string,
  typeParams: string,
  genericParams: Set<string>,
): { shape: string; referencedTypes: string[] } {
  const declLine = lines[startIdx].trim();
  const isEnum = typeKind === "enum";
  const isRecord = typeKind.includes("record");

  if (isEnum) {
    let body = "";
    let depth = 0;
    for (let i = startIdx; i < lines.length && i < startIdx + 30; i++) {
      const l = lines[i].trim();
      body += " " + l;
      depth += countBraceDelta(l);
      if (body.includes("{") && depth <= 0) break;
    }
    const inner = /\{([\s\S]*?)\}/.exec(body)?.[1] ?? "";
    const members = cleanAttributeAnnotations(inner)
      .split(",")
      .map((m) => m.trim())
      .filter(Boolean);
    return {
      shape: `enum ${typeName} { ${members.join(", ")} }`,
      referencedTypes: [],
    };
  }

  if (isRecord && declLine.includes("(")) {
    const full = collectParenStatement(lines, startIdx, 24);
    const openIdx = full.indexOf("(");
    let depth = 0;
    let closeIdx = -1;
    for (let k = openIdx; k < full.length; k++) {
      if (full[k] === "(") depth++;
      else if (full[k] === ")") {
        depth--;
        if (depth === 0) {
          closeIdx = k;
          break;
        }
      }
    }
    const params =
      closeIdx > openIdx ? cleanAttributeAnnotations(full.slice(openIdx, closeIdx + 1)) : "()";
    const basePart =
      closeIdx > 0
        ? full
            .slice(closeIdx + 1)
            .replace(/\{[\s\S]*$/, "")
            .replace(/;\s*$/, "")
            .trim()
        : "";
    const suffix = basePart ? ` ${basePart}` : "";
    const header = `${typeKind} ${typeName}${typeParams}${params}${suffix}`;
    return {
      shape: header,
      referencedTypes: extractTypeIdentifiers(`${params} ${basePart}`, genericParams),
    };
  }

  let braceDepth = 0;
  let entered = false;
  const members: string[] = [];
  const refs = new Set<string>();
  const headerPart = declLine.replace(/\{.*$/, "").replace(/;\s*$/, "").trim();
  const colonIdx = headerPart.indexOf(":");
  if (colonIdx >= 0) {
    for (const r of extractTypeIdentifiers(headerPart.slice(colonIdx + 1), genericParams))
      refs.add(r);
  }
  const whereIdx = headerPart.indexOf(" where ");
  if (whereIdx >= 0) {
    for (const r of extractTypeIdentifiers(headerPart.slice(whereIdx + 7), genericParams))
      refs.add(r);
  }

  for (let i = startIdx; i < lines.length && i < startIdx + 120; i++) {
    const l = lines[i].trim();
    const delta = countBraceDelta(l);
    if (i > startIdx && braceDepth === 1) {
      if (typeKind === "interface") {
        const ifaceSig = l.replace(/;\s*$/, "").trim();
        if (
          ifaceSig &&
          !ifaceSig.startsWith("///") &&
          !ifaceSig.startsWith("[") &&
          ifaceSig !== "}"
        ) {
          members.push(ifaceSig);
          for (const r of extractTypeIdentifiers(ifaceSig, genericParams)) refs.add(r);
        }
      } else {
        const propMatch =
          /^public\s+(?:static\s+|readonly\s+|required\s+|virtual\s+|override\s+)*([\w<>?,\s()[\].]+?)\s+(\w+)\s*(?:\{|=>)/.exec(
            l,
          );
        if (propMatch && !l.includes("(")) {
          const propType = propMatch[1].trim();
          const propName = propMatch[2];
          if (members.length < 10) members.push(`${propType} ${propName}`);
          for (const r of extractTypeIdentifiers(propType, genericParams)) refs.add(r);
        }
        const ctorMatch = new RegExp(`^public\\s+${typeName}\\s*\\(`).exec(l);
        if (ctorMatch) {
          const fullCtor = collectParenStatement(lines, i, 6);
          const open = fullCtor.indexOf("(");
          const close = fullCtor.indexOf(")", open);
          if (open >= 0 && close > open) {
            const ctorParams = cleanAttributeAnnotations(fullCtor.slice(open, close + 1));
            members.push(`${typeName}${ctorParams}`);
            for (const r of extractTypeIdentifiers(ctorParams, genericParams)) refs.add(r);
          }
        }
      }
    }
    braceDepth += delta;
    if (braceDepth > 0) entered = true;
    if (entered && braceDepth <= 0) break;
  }

  const compactHeader = headerPart.replace(/^public\s+/, "");
  const shape = members.length > 0 ? `${compactHeader} { ${members.join("; ")}; }` : compactHeader;
  return { shape, referencedTypes: [...refs] };
}

function csFamilyAndCard(namespaceName: string): { family: string; card: string } {
  if (namespaceName === "Pe.Space" || namespaceName.startsWith("Pe.Space.")) {
    return { family: "space", card: "pe-space" };
  }
  if (namespaceName.startsWith("Pe.Shared.RevitData.")) {
    const area = namespaceName.slice("Pe.Shared.RevitData.".length).split(".")[0].toLowerCase();
    return { family: area, card: area === "space" ? "pe-space" : `pe-${area}` };
  }
  if (namespaceName.startsWith("Pe.Revit.")) {
    const area = namespaceName.slice("Pe.Revit.".length).split(".")[0].toLowerCase();
    return { family: area, card: `pe-revit-${area}` };
  }
  if (namespaceName.startsWith("Pe.")) {
    const area = namespaceName.slice("Pe.".length).split(".")[0].toLowerCase();
    return { family: area, card: `pe-${area}` };
  }
  const slug = namespaceName.toLowerCase().replace(/[^a-z0-9]+/g, "-");
  return { family: slug || "csharp", card: `cs-${slug || "core"}` };
}

function readCsprojImplicitUsings(csprojPath: string): string[] {
  if (!existsSync(csprojPath)) return [];
  const text = readFileSync(csprojPath, "utf8");
  const usings: string[] = [];
  for (const m of text.matchAll(/<Using\s+Include="([^"]+)"\s*\/>/g)) {
    usings.push(m[1].trim());
  }
  return usings;
}

export function extractCSharpProjects(
  repoRoot: string,
  dotnetDirOverride?: string,
): {
  symbols: SymbolEntry[];
  excludedHiddenCount: number;
  typesByFqn: Map<string, CsTypeDecl>;
  typesBySimpleName: Map<string, CsTypeDecl[]>;
  memberChecks: CsMemberRefCheck[];
} {
  const dotnetDir = dotnetDirOverride ?? join(repoRoot, "dotnet");
  if (!existsSync(dotnetDir)) {
    return {
      symbols: [],
      excludedHiddenCount: 0,
      typesByFqn: new Map(),
      typesBySimpleName: new Map(),
      memberChecks: [],
    };
  }

  const projectDirs: { dir: string; implicitUsings: string[] }[] = [];
  const entries = readdirSync(dotnetDir, { withFileTypes: true });
  const hasSubProjects = entries.some(
    (e) => e.isDirectory() && e.name.startsWith("Pe.") && !/\.Tests?$/i.test(e.name),
  );

  if (hasSubProjects) {
    for (const entry of entries) {
      if (!entry.isDirectory() || !entry.name.startsWith("Pe.")) continue;
      if (/\.Tests?$/i.test(entry.name)) continue;
      const dir = join(dotnetDir, entry.name);
      const csproj = join(dir, `${entry.name}.csproj`);
      if (!existsSync(csproj)) continue;
      projectDirs.push({ dir, implicitUsings: readCsprojImplicitUsings(csproj) });
    }
  } else {
    const csprojs = entries.filter((e) => e.isFile() && e.name.endsWith(".csproj"));
    const implicitUsings = csprojs.flatMap((c) =>
      readCsprojImplicitUsings(join(dotnetDir, c.name)),
    );
    projectDirs.push({ dir: dotnetDir, implicitUsings });
  }

  const typesByFqn = new Map<string, CsTypeDecl>();
  const typesBySimpleName = new Map<string, CsTypeDecl[]>();
  const memberChecks: CsMemberRefCheck[] = [];
  const symbolMap = new Map<string, SymbolEntry>();
  let totalPublicCount = 0;

  const registerType = (decl: CsTypeDecl) => {
    const existing = typesByFqn.get(decl.fqn);
    if (!existing || (decl.indexed && !existing.indexed)) {
      typesByFqn.set(decl.fqn, decl);
    }
    const list = typesBySimpleName.get(decl.simpleName) ?? [];
    if (!list.some((x) => x.fqn === decl.fqn)) {
      list.push(decl);
      typesBySimpleName.set(decl.simpleName, list);
    }
  };

  for (const { dir, implicitUsings } of projectDirs) {
    const csFiles = walkFiles(
      dir,
      (p) => p.endsWith(".cs") && !p.endsWith(".g.cs") && !p.endsWith(".generated.cs"),
    );

    for (const file of csFiles) {
      const text = readFileSync(file, "utf8");
      const rel = normalizePath(relative(repoRoot, file));
      const lines = text.split(/\r?\n/);

      const fileUsings = [...implicitUsings];
      for (const m of text.matchAll(/^(?:global\s+)?using\s+([\w.]+)\s*;/gm)) {
        fileUsings.push(m[1]);
      }

      let currentNamespace = "";
      let braceDepth = 0;
      const typeStack: {
        name: string;
        isPublic: boolean;
        isInterface: boolean;
        braceDepthAtDecl: number;
        genericParams: Set<string>;
      }[] = [];

      for (let i = 0; i < lines.length; i++) {
        const trimmed = lines[i].trim();
        const delta = countBraceDelta(lines[i]);

        const fileNsMatch = /^namespace\s+([\w.]+)\s*;/.exec(trimmed);
        if (fileNsMatch) {
          currentNamespace = fileNsMatch[1];
          braceDepth += delta;
          continue;
        }
        const blockNsMatch = /^namespace\s+([\w.]+)\s*(?:\{|$)/.exec(trimmed);
        if (blockNsMatch) {
          currentNamespace = blockNsMatch[1];
          braceDepth += delta;
          continue;
        }

        const typeMatch =
          /^(public|internal|private|protected)?\s*(?:static\s+|sealed\s+|readonly\s+|partial\s+|abstract\s+|ref\s+)*(record\s+struct|record\s+class|class|record|struct|interface|enum)\s+(\w+)(<[^>]+>)?/.exec(
            trimmed,
          );
        if (typeMatch && !trimmed.startsWith("///") && !trimmed.startsWith("//")) {
          const access = typeMatch[1] ?? "internal";
          const typeKind = typeMatch[2].replace(/\s+/g, " ");
          const typeName = typeMatch[3];
          const typeParams = typeMatch[4] ?? "";
          const ancestorsPublic = typeStack.every((t) => t.isPublic);
          const isPublic = access === "public" && ancestorsPublic;
          const genericParams = parseGenericParamNames(typeParams);
          for (const ancestor of typeStack) {
            for (const gp of ancestor.genericParams) genericParams.add(gp);
          }

          const enclosingPath = [...typeStack.map((t) => t.name), typeName].join(".");
          const fqn = currentNamespace ? `${currentNamespace}.${enclosingPath}` : enclosingPath;
          const opensBlock =
            trimmed.includes("{") || (i + 1 < lines.length && lines[i + 1].trim().startsWith("{"));

          if (isPublic) {
            totalPublicCount++;
            const meta = extractLeadingCsMetadata(lines, i);
            const { shape, referencedTypes } = extractCsTypeShape(
              lines,
              i,
              typeKind,
              typeName,
              typeParams,
              genericParams,
            );
            const indexed = Boolean(meta.summary && meta.stability.stability !== "hidden");
            const typeDecl: CsTypeDecl = {
              fqn,
              simpleName: typeName,
              namespace: currentNamespace,
              typeKind,
              typeParams,
              header: `${typeKind} ${typeName}${typeParams}`,
              shape,
              stability: meta.stability,
              referencedTypes,
              usings: fileUsings,
              source: `${rel}:${i + 1}`,
              indexed,
            };
            registerType(typeDecl);

            if (indexed && meta.summary) {
              const id = `cs:${fqn}`;
              const { family, card } = csFamilyAndCard(currentNamespace);
              symbolMap.set(id, {
                id,
                family,
                card,
                lang: "csharp",
                kind: "type",
                name: enclosingPath,
                signature: shape,
                summary: meta.summary,
                finds: meta.finds,
                ...(meta.example ? { example: meta.example } : {}),
                stability: meta.stability.stability as IndexedStabilityTier,
                ...(meta.stability.experimentalFlavor
                  ? { experimentalFlavor: meta.stability.experimentalFlavor }
                  : {}),
                ...(meta.stability.diagnosticId
                  ? { diagnosticId: meta.stability.diagnosticId }
                  : {}),
                namespace: currentNamespace,
                referencedTypes,
                source: `${rel}:${i + 1}`,
              });
              memberChecks.push({
                symbolId: id,
                stability: meta.stability,
                namespace: currentNamespace,
                usings: fileUsings,
                referencedTypes,
                source: `${rel}:${i + 1}`,
              });
            }
          }

          if (opensBlock) {
            typeStack.push({
              name: typeName,
              isPublic,
              isInterface: typeKind === "interface",
              braceDepthAtDecl: braceDepth,
              genericParams,
            });
          }
          braceDepth += delta;
          while (
            typeStack.length > 0 &&
            braceDepth <= typeStack[typeStack.length - 1].braceDepthAtDecl
          ) {
            typeStack.pop();
          }
          continue;
        }

        const currentType = typeStack[typeStack.length - 1];
        const inPublicTypeBody =
          currentType !== undefined &&
          currentType.isPublic &&
          braceDepth === currentType.braceDepthAtDecl + 1;

        if (inPublicTypeBody && !trimmed.startsWith("///") && !trimmed.startsWith("//")) {
          const methodMatch =
            /^public\s+(?:static\s+|virtual\s+|override\s+|async\s+|new\s+|unsafe\s+)*([\w<>?,\s()[\].]+?)\s+(\w+)(<[^>]+>)?\s*\(/.exec(
              trimmed,
            );
          if (methodMatch) {
            const retType = methodMatch[1].trim();
            const methodName = methodMatch[2];
            const methodTypeParams = methodMatch[3] ?? "";
            if (methodName !== currentType.name && !retType.startsWith("operator")) {
              totalPublicCount++;
              const meta = extractLeadingCsMetadata(lines, i);
              if (meta.summary && meta.stability.stability !== "hidden") {
                const fullStmt = collectParenStatement(lines, i, 14);
                const openIdx = fullStmt.indexOf(`${methodName}${methodTypeParams}(`);
                const parenStart =
                  openIdx >= 0
                    ? openIdx + methodName.length + methodTypeParams.length
                    : fullStmt.indexOf("(");
                let depth = 0;
                let closeIdx = -1;
                for (let k = parenStart; k < fullStmt.length; k++) {
                  if (fullStmt[k] === "(") depth++;
                  else if (fullStmt[k] === ")") {
                    depth--;
                    if (depth === 0) {
                      closeIdx = k;
                      break;
                    }
                  }
                }
                const paramsRaw =
                  closeIdx >= 0
                    ? cleanAttributeAnnotations(fullStmt.slice(parenStart, closeIdx + 1))
                    : "()";
                const afterClose =
                  closeIdx >= 0
                    ? fullStmt
                        .slice(closeIdx + 1)
                        .replace(/=>[\s\S]*$/, "")
                        .replace(/\{[\s\S]*$/, "")
                        .trim()
                    : "";
                const wherePart = afterClose.startsWith("where ") ? ` ${afterClose}` : "";
                const enclosingPath = typeStack.map((t) => t.name).join(".");
                const fqnMember = currentNamespace
                  ? `${currentNamespace}.${enclosingPath}.${methodName}`
                  : `${enclosingPath}.${methodName}`;
                const id = `cs:${fqnMember}`;
                const sig = `${enclosingPath}.${methodName}${methodTypeParams}${paramsRaw} -> ${retType}${wherePart}`;

                const gp = new Set<string>(currentType.genericParams);
                for (const p of parseGenericParamNames(methodTypeParams)) gp.add(p);
                const refTypes = extractTypeIdentifiers(`${retType} ${paramsRaw} ${wherePart}`, gp);

                const { family, card } = csFamilyAndCard(currentNamespace);
                const existing = symbolMap.get(id);
                if (existing) {
                  const sigs = existing.signatures ?? [existing.signature];
                  if (!sigs.includes(sig)) sigs.push(sig);
                  existing.signatures = sigs;
                  existing.referencedTypes = [
                    ...new Set([...(existing.referencedTypes ?? []), ...refTypes]),
                  ];
                  existing.finds = [...new Set([...existing.finds, ...meta.finds])];
                } else {
                  symbolMap.set(id, {
                    id,
                    family,
                    card,
                    lang: "csharp",
                    kind: "method",
                    name: `${enclosingPath}.${methodName}`,
                    signature: sig,
                    summary: meta.summary,
                    finds: meta.finds,
                    ...(meta.example ? { example: meta.example } : {}),
                    stability: meta.stability.stability as IndexedStabilityTier,
                    ...(meta.stability.experimentalFlavor
                      ? { experimentalFlavor: meta.stability.experimentalFlavor }
                      : {}),
                    ...(meta.stability.diagnosticId
                      ? { diagnosticId: meta.stability.diagnosticId }
                      : {}),
                    namespace: currentNamespace,
                    referencedTypes: refTypes,
                    source: `${rel}:${i + 1}`,
                  });
                }

                memberChecks.push({
                  symbolId: id,
                  stability: meta.stability,
                  namespace: currentNamespace,
                  usings: fileUsings,
                  referencedTypes: refTypes,
                  source: `${rel}:${i + 1}`,
                });
              }
            }
          }
        }

        braceDepth += delta;
        while (
          typeStack.length > 0 &&
          braceDepth <= typeStack[typeStack.length - 1].braceDepthAtDecl
        ) {
          typeStack.pop();
        }
      }
    }
  }

  const symbols = [...symbolMap.values()].sort((a, b) => a.id.localeCompare(b.id));
  const indexedCount = symbols.length;
  return {
    symbols,
    excludedHiddenCount: Math.max(0, totalPublicCount - indexedCount),
    typesByFqn,
    typesBySimpleName,
    memberChecks,
  };
}

function resolveCsType(
  refName: string,
  fromNamespace: string,
  usings: string[],
  typesByFqn: Map<string, CsTypeDecl>,
  typesBySimpleName: Map<string, CsTypeDecl[]>,
): CsTypeDecl | undefined {
  if (fromNamespace) {
    const sameNs = typesByFqn.get(`${fromNamespace}.${refName}`);
    if (sameNs) return sameNs;
  }
  for (const u of usings) {
    const match = typesByFqn.get(`${u}.${refName}`);
    if (match) return match;
  }
  const candidates = typesBySimpleName.get(refName);
  if (candidates && candidates.length === 1) return candidates[0];
  return undefined;
}

export function checkCSharpMonotonicStability(
  typesByFqn: Map<string, CsTypeDecl>,
  typesBySimpleName: Map<string, CsTypeDecl[]>,
  memberChecks: CsMemberRefCheck[],
): StabilityViolation[] {
  const violations: StabilityViolation[] = [];
  const seen = new Set<string>();

  for (const check of memberChecks) {
    if (check.stability.stability === "hidden") continue;
    const fromRank = stabilityRank(check.stability.stability, check.stability.experimentalFlavor);
    for (const refName of check.referencedTypes) {
      const target = resolveCsType(
        refName,
        check.namespace,
        check.usings,
        typesByFqn,
        typesBySimpleName,
      );
      if (!target) continue;
      if (`cs:${target.fqn}` === check.symbolId) continue;
      const toRank = stabilityRank(target.stability.stability, target.stability.experimentalFlavor);
      if (fromRank > toRank) {
        const key = `${check.symbolId}->cs:${target.fqn}`;
        if (seen.has(key)) continue;
        seen.add(key);
        violations.push({
          from: check.symbolId,
          fromStability: check.stability.stability,
          ...(check.stability.experimentalFlavor
            ? { fromFlavor: check.stability.experimentalFlavor }
            : {}),
          to: `cs:${target.fqn}`,
          toStability: target.stability.stability,
          ...(target.stability.experimentalFlavor
            ? { toFlavor: target.stability.experimentalFlavor }
            : {}),
          reason: `signature references ${target.fqn} (${target.stability.stability})`,
          source: check.source,
        });
      }
    }
  }
  return violations;
}

function jsDocTag(symbol: ts.Symbol, tagName: string): string | undefined {
  for (const tag of symbol.getJsDocTags()) {
    if (tag.name === tagName) {
      const text = tag.text
        ?.map((t) => t.text)
        .join("")
        .trim();
      if (text) return text;
    }
  }
  return undefined;
}

function jsDocSummary(checker: ts.TypeChecker, symbol: ts.Symbol): string | undefined {
  const explicit = jsDocTag(symbol, "summary");
  if (explicit) return explicit;
  const doc = ts.displayPartsToString(symbol.getDocumentationComment(checker)).trim();
  return doc || undefined;
}

function countExportedDeclsInTsFile(filePath: string): {
  exportCount: number;
  hasStabilityTag: boolean;
} {
  const text = readFileSync(filePath, "utf8");
  const hasStabilityTag = /@stability\b/.test(text);
  const sf = ts.createSourceFile(filePath, text, ts.ScriptTarget.ESNext, false);
  let exportCount = 0;
  sf.forEachChild((node) => {
    const mods = ts.canHaveModifiers(node) ? ts.getModifiers(node) : undefined;
    if (!mods?.some((m) => m.kind === ts.SyntaxKind.ExportKeyword)) return;
    if (ts.isVariableStatement(node)) {
      exportCount += node.declarationList.declarations.length;
    } else if (
      ts.isFunctionDeclaration(node) ||
      ts.isClassDeclaration(node) ||
      ts.isInterfaceDeclaration(node) ||
      ts.isTypeAliasDeclaration(node) ||
      ts.isEnumDeclaration(node)
    ) {
      exportCount++;
    }
  });
  return { exportCount, hasStabilityTag };
}

interface DiscoveredTsPackage {
  dir: string;
  name: string;
  family: string;
  card: string;
  srcFiles: string[];
  rootEntry?: string;
  tsconfigPath?: string;
}

function discoverTsPackages(repoRoot: string): DiscoveredTsPackage[] {
  const tsDir = join(repoRoot, "ts");
  const candidateDirs: string[] = [];

  for (const group of ["packages", "products"]) {
    const groupDir = join(tsDir, group);
    if (!existsSync(groupDir)) continue;
    for (const entry of readdirSync(groupDir, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      const first = join(groupDir, entry.name);
      if (existsSync(join(first, "package.json")) && existsSync(join(first, "src"))) {
        candidateDirs.push(first);
      } else if (group === "products") {
        for (const sub of readdirSync(first, { withFileTypes: true })) {
          if (!sub.isDirectory()) continue;
          const nested = join(first, sub.name);
          if (existsSync(join(nested, "package.json")) && existsSync(join(nested, "src"))) {
            candidateDirs.push(nested);
          }
        }
      }
    }
  }

  const out: DiscoveredTsPackage[] = [];
  for (const dir of candidateDirs) {
    const pkgJson = JSON.parse(readFileSync(join(dir, "package.json"), "utf8")) as {
      name?: string;
      exports?: Record<string, string | { types?: string; import?: string; default?: string }>;
    };
    const name = pkgJson.name ?? basename(dir);
    const short = name.replace(/^@pe\//, "");
    const family = short.replace(/-(?:domain|contract|host|web)$/, "");
    const card = short;
    const srcFiles = walkFiles(
      join(dir, "src"),
      (p) =>
        /\.(?:ts|tsx)$/.test(p) && !/\.(?:test|spec|typecheck|d|generated)\.(?:ts|tsx)$/.test(p),
    );
    let rootEntry: string | undefined;
    const dotExport = pkgJson.exports?.["."];
    const dotTarget =
      typeof dotExport === "string"
        ? dotExport
        : (dotExport?.types ?? dotExport?.import ?? dotExport?.default);
    if (dotTarget && existsSync(join(dir, dotTarget))) {
      rootEntry = resolve(dir, dotTarget);
    } else if (existsSync(join(dir, "src/index.ts"))) {
      rootEntry = join(dir, "src/index.ts");
    } else if (existsSync(join(dir, "src/standalone.ts"))) {
      rootEntry = join(dir, "src/standalone.ts");
    }
    const tsconfigPath = existsSync(join(dir, "tsconfig.json"))
      ? join(dir, "tsconfig.json")
      : undefined;
    out.push({ dir, name, family, card, srcFiles, rootEntry, tsconfigPath });
  }
  return out;
}

export function extractTsModule(
  repoRoot: string,
  entryFiles: string | string[],
  packageName: string,
  family: string,
  card: string,
  tsconfigPath?: string,
): {
  symbols: SymbolEntry[];
  dtoShapes: Map<string, string>;
  excludedHiddenCount: number;
  violations: StabilityViolation[];
} {
  const files = Array.isArray(entryFiles) ? entryFiles : [entryFiles];
  let compilerOptions: ts.CompilerOptions = {
    target: ts.ScriptTarget.ESNext,
    module: ts.ModuleKind.ESNext,
    moduleResolution: ts.ModuleResolutionKind.Bundler,
    allowImportingTsExtensions: true,
    noEmit: true,
    skipLibCheck: true,
    strict: true,
  };
  if (tsconfigPath && statSync(tsconfigPath, { throwIfNoEntry: false })?.isFile()) {
    const cfg = ts.readConfigFile(tsconfigPath, ts.sys.readFile);
    const parsed = ts.parseJsonConfigFileContent(cfg.config, ts.sys, dirname(tsconfigPath));
    compilerOptions = { ...parsed.options, noEmit: true, skipLibCheck: true };
  }

  const program = ts.createProgram(files, compilerOptions);
  const checker = program.getTypeChecker();

  const exportedPairs: { exp: ts.Symbol; resolved: ts.Symbol }[] = [];
  const seenResolved = new Set<ts.Symbol>();
  for (const file of files) {
    const sf = program.getSourceFile(file);
    if (!sf) continue;
    const modSym = checker.getSymbolAtLocation(sf);
    if (!modSym) continue;
    for (const exp of checker.getExportsOfModule(modSym)) {
      const resolved = exp.flags & ts.SymbolFlags.Alias ? checker.getAliasedSymbol(exp) : exp;
      if (seenResolved.has(resolved)) continue;
      seenResolved.add(resolved);
      exportedPairs.push({ exp, resolved });
    }
  }

  const symbols: SymbolEntry[] = [];
  const dtoShapes = new Map<string, string>();
  const symbolStability = new Map<
    ts.Symbol,
    { id: string; spec: StabilitySpec; source: string; name: string }
  >();
  let excludedHiddenCount = 0;

  for (const { exp, resolved } of exportedPairs) {
    const decl = resolved.valueDeclaration ?? resolved.declarations?.[0];
    if (!decl) continue;
    const sf = decl.getSourceFile();
    const rel = normalizePath(relative(repoRoot, sf.fileName));
    const line = sf.getLineAndCharacterOfPosition(decl.getStart(sf)).line + 1;
    const source = `${rel}:${line}`;

    const summary = jsDocSummary(checker, resolved) ?? jsDocSummary(checker, exp);
    const stabilityRaw = jsDocTag(resolved, "stability") ?? jsDocTag(exp, "stability");
    const diagnosticIdRaw = jsDocTag(resolved, "diagnosticId") ?? jsDocTag(exp, "diagnosticId");
    const spec = summary
      ? parseStabilityTag(stabilityRaw, diagnosticIdRaw)
      : { stability: "hidden" as const };

    const exportName = exp.getName();
    const id = `ts:${packageName}#${exportName}`;
    symbolStability.set(resolved, { id, spec, source, name: exportName });
    symbolStability.set(exp, { id, spec, source, name: exportName });

    if (
      ts.isInterfaceDeclaration(decl) ||
      ts.isTypeAliasDeclaration(decl) ||
      ts.isEnumDeclaration(decl)
    ) {
      dtoShapes.set(exportName, formatTsDeclSingleLine(decl, sf, checker));
    }

    if (spec.stability === "hidden" || !summary) {
      excludedHiddenCount++;
      continue;
    }

    const findsRaw = jsDocTag(resolved, "finds") ?? jsDocTag(exp, "finds") ?? "";
    const finds = findsRaw
      ? findsRaw
          .split(",")
          .map((s) => s.trim())
          .filter(Boolean)
      : [];
    const example = jsDocTag(resolved, "example") ?? jsDocTag(exp, "example");
    const type = checker.getTypeOfSymbolAtLocation(resolved, decl);
    const sigs = type.getCallSignatures();
    let signature = `${exportName}: ${checker.typeToString(type, decl, ts.TypeFormatFlags.NoTruncation)}`;
    let kind: SymbolKind = "const";
    if (sigs.length > 0) {
      kind = "function";
      signature = `${exportName}${checker.signatureToString(sigs[0], decl, ts.TypeFormatFlags.NoTruncation)}`;
    } else if (
      ts.isInterfaceDeclaration(decl) ||
      ts.isTypeAliasDeclaration(decl) ||
      ts.isClassDeclaration(decl) ||
      ts.isEnumDeclaration(decl)
    ) {
      kind = "type";
      signature = dtoShapes.get(exportName) ?? signature;
    }

    const refTypes = new Set<string>();
    const visitRefs = (node: ts.Node) => {
      if (ts.isTypeReferenceNode(node)) {
        refTypes.add(node.typeName.getText(sf));
      }
      ts.forEachChild(node, visitRefs);
    };
    visitRefs(decl);

    symbols.push({
      id,
      family,
      card,
      lang: "ts",
      kind,
      name: exportName,
      signature,
      summary,
      finds,
      ...(example ? { example } : {}),
      stability: spec.stability,
      ...(spec.experimentalFlavor ? { experimentalFlavor: spec.experimentalFlavor } : {}),
      ...(spec.diagnosticId ? { diagnosticId: spec.diagnosticId } : {}),
      packageName,
      referencedTypes: [...refTypes],
      source,
    });
  }

  const violations: StabilityViolation[] = [];
  for (const { resolved } of exportedPairs) {
    const fromInfo = symbolStability.get(resolved);
    if (!fromInfo || fromInfo.spec.stability === "hidden") continue;
    const decl = resolved.valueDeclaration ?? resolved.declarations?.[0];
    if (!decl) continue;
    const fromRank = stabilityRank(fromInfo.spec.stability, fromInfo.spec.experimentalFlavor);

    const checkedPairs = new Set<string>();
    const checkTarget = (targetSym: ts.Symbol | undefined, reason: string) => {
      if (!targetSym) return;
      const aliased =
        targetSym.flags & ts.SymbolFlags.Alias ? checker.getAliasedSymbol(targetSym) : targetSym;
      if (aliased === resolved) return;
      const toInfo = symbolStability.get(aliased);
      if (!toInfo) return;
      const toRank = stabilityRank(toInfo.spec.stability, toInfo.spec.experimentalFlavor);
      if (fromRank > toRank) {
        const pairKey = `${fromInfo.id}->${toInfo.id}`;
        if (checkedPairs.has(pairKey)) return;
        checkedPairs.add(pairKey);
        violations.push({
          from: fromInfo.id,
          fromStability: fromInfo.spec.stability,
          ...(fromInfo.spec.experimentalFlavor
            ? { fromFlavor: fromInfo.spec.experimentalFlavor }
            : {}),
          to: toInfo.id,
          toStability: toInfo.spec.stability,
          ...(toInfo.spec.experimentalFlavor ? { toFlavor: toInfo.spec.experimentalFlavor } : {}),
          reason,
          source: fromInfo.source,
        });
      }
    };

    const visit = (node: ts.Node) => {
      if (ts.isTypeReferenceNode(node)) {
        const sym = checker.getSymbolAtLocation(node.typeName);
        if (sym) checkTarget(sym, `signature references type ${sym.getName()}`);
      } else if (ts.isIdentifier(node)) {
        const sym = checker.getSymbolAtLocation(node);
        if (sym) checkTarget(sym, `references ${sym.getName()}`);
      }
      ts.forEachChild(node, visit);
    };
    visit(decl);
  }

  return { symbols, dtoShapes, excludedHiddenCount, violations };
}

function extractAllTsPackages(repoRoot: string): {
  symbols: SymbolEntry[];
  dtoShapesByCard: Map<string, Map<string, string>>;
  excludedHiddenCount: number;
  violations: StabilityViolation[];
} {
  const packages = discoverTsPackages(repoRoot);
  const symbols: SymbolEntry[] = [];
  const dtoShapesByCard = new Map<string, Map<string, string>>();
  const violations: StabilityViolation[] = [];
  let excludedHiddenCount = 0;

  for (const pkg of packages) {
    let pkgExportCount = 0;
    let hasOptIn = false;
    for (const file of pkg.srcFiles) {
      const scan = countExportedDeclsInTsFile(file);
      pkgExportCount += scan.exportCount;
      if (scan.hasStabilityTag) hasOptIn = true;
    }
    if (!hasOptIn) {
      excludedHiddenCount += pkgExportCount;
      continue;
    }
    const entries = pkg.rootEntry ? [pkg.rootEntry, ...pkg.srcFiles] : pkg.srcFiles;
    const extracted = extractTsModule(
      repoRoot,
      entries,
      pkg.name,
      pkg.family,
      pkg.card,
      pkg.tsconfigPath,
    );
    symbols.push(...extracted.symbols);
    excludedHiddenCount += extracted.excludedHiddenCount;
    violations.push(...extracted.violations);
    const existingShapes = dtoShapesByCard.get(pkg.card) ?? new Map<string, string>();
    for (const [k, v] of extracted.dtoShapes) existingShapes.set(k, v);
    dtoShapesByCard.set(pkg.card, existingShapes);
  }

  return { symbols, dtoShapesByCard, excludedHiddenCount, violations };
}

interface SdkRoleConfig {
  id: string;
  title: string;
  summary: string;
  methods: readonly string[];
  finds: readonly string[];
}

export const SDK_CLIENT_ROLES: readonly SdkRoleConfig[] = [
  {
    id: "revit.sessions",
    title: "revit.sessions (@positive-energy/sdk-client)",
    summary: "Discover, match, start, stop, reset, and inspect Revit sessions and installs.",
    methods: [
      "listSessions",
      "getSessionStatus",
      "getSessionLogs",
      "startSession",
      "stopSession",
      "resetSession",
      "matchSession",
      "releaseSession",
      "listRevitInstalls",
      "getStatus",
      "ping",
    ],
    finds: ["revit sessions", "start revit", "stop revit", "match session", "revit status"],
  },
  {
    id: "revit.docs.open",
    title: "revit.docs.open (@positive-energy/sdk-client)",
    summary: "List, open, reopen, clone, and reload Revit documents.",
    methods: ["listDocs", "openDocument", "reopenDocument", "cloneDocument", "reloadDocument"],
    finds: ["open revit model", "list open documents", "clone model", "reopen document", "reload"],
  },
  {
    id: "revit.docs.save",
    title: "revit.docs.save (@positive-energy/sdk-client)",
    summary: "Save, fork, close documents and inspect holdings, changes, and unsynced work.",
    methods: [
      "saveDocument",
      "saveFork",
      "closeDocument",
      "getDocumentHoldings",
      "getDocumentChanges",
      "listUnsyncedHeld",
    ],
    finds: ["save revit model", "save fork", "close document", "document changes", "unsynced"],
  },
  {
    id: "revit.seat",
    title: "revit.seat (@positive-energy/sdk-client)",
    summary:
      "Acquire desktop seat leases, inspect/dismiss Revit dialogs, focus windows, capture, and drive gestures.",
    methods: [
      "seatStatus",
      "seatAcquire",
      "seatRelease",
      "seatDialogs",
      "seatRevits",
      "seatPress",
      "seatDismiss",
      "seatCapture",
      "seatFocus",
      "seatGesture",
    ],
    finds: ["seat lease", "revit dialog", "dismiss dialog", "focus window", "seat capture"],
  },
  {
    id: "revit.cloud",
    title: "revit.cloud (@positive-energy/sdk-client)",
    summary:
      "Search Autodesk Cloud (ACC/BIM 360) models, list recent/versions, probe SSO, and download versions.",
    methods: [
      "searchCloud",
      "listCloudRecent",
      "probeCloudSso",
      "listCloudVersions",
      "downloadCloudVersion",
    ],
    finds: ["autodesk cloud", "acc model", "bim 360", "cloud versions", "download cloud"],
  },
  {
    id: "revit.ops",
    title: "revit.ops (@positive-energy/sdk-client)",
    summary:
      "Invoke, poll, cancel, and reconcile Revit operations and subscribe to document event streams.",
    methods: [
      "invokeOp",
      "getOp",
      "cancelOp",
      "getClaim",
      "reconcileClaim",
      "subscribeEvents",
      "ackEvents",
      "watchEvents",
    ],
    finds: ["invoke op", "cancel op", "reconcile claim", "revit events", "watch events"],
  },
];

const SDK_CLIENT_HIDDEN_METHODS = new Set([
  "lastObservedCursor",
  "lastResyncRequired",
  "fromPipe",
  "fromLaunch",
  "validateCompatibility",
  "tryParseResyncPayload",
  "childPid",
  "sendRpc",
  "sendRawRpc",
  "servePing",
  "planSession",
  "hotReloadSession",
  "checkUpdate",
  "applyUpdate",
  "getUpdateStatus",
  "verifyProcess",
  "forPipe",
  "getGenerationStatus",
  "reloadGeneration",
  "shutdown",
  "rehearseRun",
  "rehearseApply",
  "runTests",
  "close",
]);

function formatTsDeclSingleLine(
  decl: ts.Declaration,
  sf: ts.SourceFile,
  checker: ts.TypeChecker,
): string {
  if (ts.isTypeAliasDeclaration(decl)) {
    const rhsText = decl.type.getText(sf).replace(/\s+/g, " ").trim();
    if (
      /^\(typeof \w+\)\[number\]$/.test(rhsText) ||
      /^\(typeof \w+\)\[keyof typeof \w+\]$/.test(rhsText)
    ) {
      const resolved = checker.typeToString(
        checker.getTypeAtLocation(decl),
        decl,
        ts.TypeFormatFlags.NoTruncation,
      );
      return `type ${decl.name.text} = ${resolved.replace(/\s+/g, " ")}`;
    }
    return `type ${decl.name.text} = ${rhsText}`;
  }
  if (ts.isInterfaceDeclaration(decl)) {
    const fields = decl.members
      .map((m) =>
        m
          .getText(sf)
          .replace(/\breadonly\s+/g, "")
          .replace(/;\s*$/, "")
          .replace(/\s+/g, " ")
          .trim(),
      )
      .filter(Boolean);
    const heritage = decl.heritageClauses?.map((h) => h.getText(sf)).join(" ");
    const ext = heritage ? ` ${heritage}` : "";
    return `interface ${decl.name.text}${ext} { ${fields.join("; ")} }`;
  }
  if (ts.isEnumDeclaration(decl)) {
    const members = decl.members.map((m) => m.getText(sf).replace(/\s+/g, " ")).join(", ");
    return `enum ${decl.name.text} { ${members} }`;
  }
  return decl.getText(sf).replace(/\s+/g, " ").trim();
}

function collectTypeRefNames(node: ts.Node, sf: ts.SourceFile): string[] {
  const names = new Set<string>();
  const skip = new Set([
    "Promise",
    "AsyncGenerator",
    "Omit",
    "Pick",
    "Partial",
    "Required",
    "Record",
    "Readonly",
    "ReadonlyArray",
    "Array",
    "AbortSignal",
    "Schema",
    "JsonValue",
    "JsonObject",
    "JsonArray",
    "JsonPrimitive",
    "NodeJS",
  ]);
  const visit = (n: ts.Node) => {
    if (ts.isTypeReferenceNode(n)) {
      const raw = n.typeName.getText(sf);
      if (!skip.has(raw) && /^[A-Z]/.test(raw)) names.add(raw);
    }
    ts.forEachChild(n, visit);
  };
  visit(node);
  return [...names];
}

function resolveSdkClientDts(repoRoot: string): string | undefined {
  const candidates = [
    join(repoRoot, "ts/apps/host/node_modules/@positive-energy/sdk-client/dist/client.d.ts"),
    join(
      repoRoot,
      "ts/packages/host-contracts/node_modules/@positive-energy/sdk-client/dist/client.d.ts",
    ),
    join(
      repoRoot,
      "ts/packages/host-core/node_modules/@positive-energy/sdk-client/dist/client.d.ts",
    ),
    join(repoRoot, "ts/node_modules/@positive-energy/sdk-client/dist/client.d.ts"),
  ];
  return candidates.find((p) => existsSync(p));
}

interface SdkTypeInfo {
  name: string;
  shape: string;
  refs: string[];
  fieldCount: number;
  isUnion: boolean;
}

function collectSdkNamedTypes(
  program: ts.Program,
  checker: ts.TypeChecker,
): Map<string, SdkTypeInfo> {
  const map = new Map<string, SdkTypeInfo>();
  for (const sf of program.getSourceFiles()) {
    if (!sf.fileName.includes("@positive-energy/sdk-client")) continue;
    sf.forEachChild((node) => {
      if (ts.isInterfaceDeclaration(node)) {
        const name = node.name.text;
        const shape = formatTsDeclSingleLine(node, sf, checker);
        map.set(name, {
          name,
          shape,
          refs: collectTypeRefNames(node, sf).filter((r) => r !== name),
          fieldCount: node.members.length,
          isUnion: false,
        });
      } else if (ts.isTypeAliasDeclaration(node)) {
        const name = node.name.text;
        const shape = formatTsDeclSingleLine(node, sf, checker);
        const isUnion = !shape.includes("{");
        map.set(name, {
          name,
          shape,
          refs: isUnion ? [] : collectTypeRefNames(node.type, sf).filter((r) => r !== name),
          fieldCount: 1,
          isUnion,
        });
      }
    });
  }
  return map;
}

function compactSdkSignature(rawMemberText: string): string {
  return rawMemberText
    .replace(/;\s*$/, "")
    .replace(/\s+/g, " ")
    .replace(/:\s*\(/, "(")
    .replace(/\)\s*=>\s*/, "): ")
    .replace(/\bsignal\?:\s*AbortSignal,\s*/g, "")
    .replace(/,\s*signal\?:\s*AbortSignal/g, "")
    .replace(/\(signal\?:\s*AbortSignal\)/g, "()")
    .replace(/,\s*pipeName\?:\s*string/g, "")
    .replace(/\(pipeName\?:\s*string\)/g, "()")
    .replace(/,\s*stateRoot\?:\s*string/g, "")
    .trim();
}

function splitMethodParamAndReturnTypes(
  member: ts.ClassElement,
  sf: ts.SourceFile,
): { paramTypes: string[]; returnTypes: string[] } {
  const paramTypes = new Set<string>();
  const returnTypes = new Set<string>();

  if (ts.isMethodDeclaration(member)) {
    for (const p of member.parameters) {
      if (p.type) {
        for (const t of collectTypeRefNames(p.type, sf)) paramTypes.add(t);
      }
    }
    if (member.type) {
      for (const t of collectTypeRefNames(member.type, sf)) returnTypes.add(t);
    }
  } else if (
    ts.isPropertyDeclaration(member) &&
    member.type &&
    ts.isFunctionTypeNode(member.type)
  ) {
    for (const p of member.type.parameters) {
      if (p.type) {
        for (const t of collectTypeRefNames(p.type, sf)) paramTypes.add(t);
      }
    }
    if (member.type.type) {
      for (const t of collectTypeRefNames(member.type.type, sf)) returnTypes.add(t);
    }
  }

  return { paramTypes: [...paramTypes], returnTypes: [...returnTypes] };
}

function pruneCompactTypeShape(info: SdkTypeInfo, maxFields = 8): string {
  if (info.isUnion || info.fieldCount <= maxFields) return info.shape;
  const open = info.shape.indexOf("{");
  const close = info.shape.lastIndexOf("}");
  if (open < 0 || close <= open) return info.shape;
  const fields = info.shape
    .slice(open + 1, close)
    .split(";")
    .map((f) => f.trim())
    .filter(Boolean);
  if (fields.length <= maxFields) return info.shape;
  const kept = fields.slice(0, maxFields);
  return `${info.shape.slice(0, open + 1)} ${kept.join("; ")}; ... (+${fields.length - maxFields} more) }`;
}

function summarizeOneLine(doc: string, maxLen = 110): string {
  const firstSentence = doc.split(/(?<=\.)\s+/)[0] ?? doc;
  return firstSentence.length <= maxLen ? firstSentence : firstSentence.slice(0, maxLen - 1) + "…";
}

function renderSdkRoleCard(
  role: SdkRoleConfig,
  entries: {
    name: string;
    compactSig: string;
    doc: string;
    paramTypes: string[];
    returnTypes: string[];
  }[],
  allTypes: Map<string, SdkTypeInfo>,
): string {
  const paramSet = new Set<string>();
  const paramQueue: { name: string; depth: number }[] = [];
  for (const e of entries) {
    for (const t of e.paramTypes) {
      if (!paramSet.has(t) && allTypes.has(t)) {
        paramSet.add(t);
        paramQueue.push({ name: t, depth: 1 });
      }
    }
  }
  while (paramQueue.length > 0) {
    const cur = paramQueue.shift()!;
    if (cur.depth >= 3) continue;
    const info = allTypes.get(cur.name);
    if (!info) continue;
    for (const ref of info.refs) {
      if (!paramSet.has(ref) && allTypes.has(ref)) {
        paramSet.add(ref);
        paramQueue.push({ name: ref, depth: cur.depth + 1 });
      }
    }
  }

  const returnDepth = new Map<string, number>();
  const retQueue: { name: string; depth: number }[] = [];
  for (const e of entries) {
    for (const t of e.returnTypes) {
      if (!paramSet.has(t) && !returnDepth.has(t) && allTypes.has(t)) {
        returnDepth.set(t, 1);
        retQueue.push({ name: t, depth: 1 });
      }
    }
  }
  while (retQueue.length > 0) {
    const cur = retQueue.shift()!;
    if (cur.depth >= 2) continue;
    const info = allTypes.get(cur.name);
    if (!info) continue;
    for (const ref of info.refs) {
      if (!paramSet.has(ref) && !returnDepth.has(ref) && allTypes.has(ref)) {
        returnDepth.set(ref, cur.depth + 1);
        retQueue.push({ name: ref, depth: cur.depth + 1 });
      }
    }
  }

  const lines: string[] = [
    `# ${role.title}`,
    role.summary,
    'import { RevitAgentClient } from "@positive-energy/sdk-client";',
    `finds: ${role.finds.join(", ")}`,
    "",
    "## Methods",
  ];
  for (const e of entries) {
    const note = e.doc ? ` — ${summarizeOneLine(e.doc)}` : "";
    lines.push(`- ${e.compactSig}${note}`);
  }

  const orderedTypes: { name: string; isReturnOnly: boolean; depth: number }[] = [];
  for (const name of paramSet) orderedTypes.push({ name, isReturnOnly: false, depth: 1 });
  for (const [name, depth] of returnDepth) orderedTypes.push({ name, isReturnOnly: true, depth });

  const renderWithBudget = (
    maxReturnDepth: number,
    pruneDepth2: boolean,
    pruneDepth1Fields?: number,
  ): string => {
    const typeLines: string[] = ["", "## Types"];
    const emitted = new Set<string>();
    for (const item of orderedTypes) {
      if (item.isReturnOnly && item.depth > maxReturnDepth) continue;
      if (emitted.has(item.name)) continue;
      const info = allTypes.get(item.name);
      if (!info) continue;
      emitted.add(item.name);
      let shape = info.shape;
      if (item.isReturnOnly && item.depth >= 2 && pruneDepth2) {
        shape = pruneCompactTypeShape(info, 6);
      } else if (item.isReturnOnly && pruneDepth1Fields !== undefined) {
        shape = pruneCompactTypeShape(info, pruneDepth1Fields);
      }
      typeLines.push(`- ${shape}`);
    }
    return [...lines, ...typeLines].join("\n") + "\n";
  };

  let card = renderWithBudget(2, false);
  if (estimateTokens(card) > 1200) {
    card = renderWithBudget(2, true);
  }
  if (estimateTokens(card) > 1200) {
    card = renderWithBudget(1, true);
  }
  if (estimateTokens(card) > 1200) {
    card = renderWithBudget(1, true, 6);
  }
  if (estimateTokens(card) > 1200) {
    card = renderWithBudget(1, true, 4);
  }

  if (estimateTokens(card) < 700) {
    const extraLines: string[] = [];
    const emitted = new Set(orderedTypes.map((t) => t.name));
    const depth2Refs: string[] = [];
    for (const item of orderedTypes) {
      const info = allTypes.get(item.name);
      if (!info) continue;
      for (const ref of info.refs) {
        if (!emitted.has(ref) && allTypes.has(ref)) {
          emitted.add(ref);
          depth2Refs.push(ref);
        }
      }
    }
    for (const ref of depth2Refs) {
      const info = allTypes.get(ref);
      if (!info) continue;
      extraLines.push(`- ${info.shape}`);
      if (estimateTokens(card + extraLines.join("\n") + "\n") >= 800) break;
    }
    if (extraLines.length > 0) {
      card = card.trimEnd() + "\n" + extraLines.join("\n") + "\n";
    }
  }

  if (estimateTokens(card) < 700) {
    const usageLines = [
      "",
      "## Usage",
      "const client = new RevitAgentClient();",
      ...entries.map((e) => `// ${role.id}: await client.${e.name}(...)`),
    ];
    const candidate = card.trimEnd() + "\n" + usageLines.join("\n") + "\n";
    if (estimateTokens(candidate) <= 1200) card = candidate;
  }

  return card;
}

export function extractSdkClient(repoRoot: string): {
  symbols: SymbolEntry[];
  cards: Record<string, string>;
  excludedHiddenCount: number;
} {
  const dtsPath = resolveSdkClientDts(repoRoot);
  if (!dtsPath) {
    return { symbols: [], cards: {}, excludedHiddenCount: 0 };
  }

  const program = ts.createProgram([dtsPath], {
    target: ts.ScriptTarget.ESNext,
    module: ts.ModuleKind.ESNext,
    moduleResolution: ts.ModuleResolutionKind.Bundler,
    noEmit: true,
    skipLibCheck: true,
  });
  const checker = program.getTypeChecker();
  const sf = program.getSourceFile(dtsPath);
  if (!sf) throw new Error(`Could not load SDK client .d.ts: ${dtsPath}`);

  const rel = normalizePath(relative(repoRoot, dtsPath));
  const allTypes = collectSdkNamedTypes(program, checker);

  const methodToRole = new Map<string, SdkRoleConfig>();
  for (const role of SDK_CLIENT_ROLES) {
    for (const m of role.methods) methodToRole.set(m, role);
  }

  const getDoc = (node: ts.Node): string => {
    const jsDocs = (node as { jsDoc?: ts.JSDoc[] }).jsDoc;
    if (!jsDocs?.length) return "";
    return jsDocs
      .map((d) => (typeof d.comment === "string" ? d.comment : ""))
      .join(" ")
      .replace(/\s+/g, " ")
      .trim();
  };

  const symbols: SymbolEntry[] = [];
  const roleEntries = new Map<
    string,
    {
      name: string;
      compactSig: string;
      doc: string;
      paramTypes: string[];
      returnTypes: string[];
    }[]
  >();
  let excludedHiddenCount = 0;

  sf.forEachChild((node) => {
    if (!ts.isClassDeclaration(node) || node.name?.text !== "RevitAgentClient") return;
    for (const member of node.members) {
      const mods = ts.canHaveModifiers(member) ? ts.getModifiers(member) : undefined;
      if (
        mods?.some(
          (m) =>
            m.kind === ts.SyntaxKind.PrivateKeyword || m.kind === ts.SyntaxKind.ProtectedKeyword,
        )
      ) {
        continue;
      }
      if (ts.isConstructorDeclaration(member)) continue;
      if (
        !ts.isMethodDeclaration(member) &&
        !ts.isPropertyDeclaration(member) &&
        !ts.isGetAccessorDeclaration(member)
      ) {
        continue;
      }
      const name = member.name?.getText(sf);
      if (!name) continue;
      const role = methodToRole.get(name);
      if (!role || SDK_CLIENT_HIDDEN_METHODS.has(name)) {
        excludedHiddenCount++;
        continue;
      }

      const line = sf.getLineAndCharacterOfPosition(member.getStart(sf)).line + 1;
      const rawText = member.getText(sf);
      const compactSig = compactSdkSignature(rawText);
      const doc = getDoc(member);
      const { paramTypes, returnTypes } = splitMethodParamAndReturnTypes(member, sf);

      const list = roleEntries.get(role.id) ?? [];
      list.push({ name, compactSig, doc, paramTypes, returnTypes });
      roleEntries.set(role.id, list);

      symbols.push({
        id: `ts:@positive-energy/sdk-client#RevitAgentClient.${name}`,
        family: role.id,
        card: role.id,
        lang: "sdk-client",
        kind: "method",
        name: `RevitAgentClient.${name}`,
        signature: compactSig,
        summary: doc || `${role.id}: ${name}`,
        finds: [
          name
            .replace(/([A-Z])/g, " $1")
            .toLowerCase()
            .trim(),
          ...role.finds.slice(0, 2),
        ],
        stability: "stable",
        packageName: "@positive-energy/sdk-client",
        referencedTypes: [...new Set([...paramTypes, ...returnTypes])],
        source: `${rel}:${line}`,
      });
    }
  });

  const cards: Record<string, string> = {};
  for (const role of SDK_CLIENT_ROLES) {
    const entries = roleEntries.get(role.id) ?? [];
    cards[role.id] = renderSdkRoleCard(role, entries, allTypes);
  }

  return { symbols, cards, excludedHiddenCount };
}

export function extractSkills(
  repoRoot: string,
  rootsOverride?: string[],
): { symbols: SymbolEntry[]; excludedHiddenCount: number } {
  const roots = rootsOverride ?? [
    join(repoRoot, "ts/packages"),
    join(repoRoot, "ts/products"),
    join(repoRoot, "ts/apps"),
    join(repoRoot, "dotnet"),
  ];
  const files: string[] = [];
  for (const r of roots) {
    files.push(...walkFiles(r, (p) => basename(p) === "SKILL.md"));
  }
  const entries: SymbolEntry[] = [];
  let excludedHiddenCount = 0;

  for (const file of files) {
    const text = readFileSync(file, "utf8");
    const fm = /^---\r?\n([\s\S]*?)\r?\n---/.exec(text);
    if (!fm) continue;
    const fields: Record<string, string> = {};
    for (const line of fm[1].split(/\r?\n/)) {
      const idx = line.indexOf(":");
      if (idx > 0) fields[line.slice(0, idx).trim()] = line.slice(idx + 1).trim();
    }
    const stabilitySpec = fields.stability
      ? parseStabilityTag(fields.stability, fields.diagnosticId)
      : { stability: "stable" as const };
    if (stabilitySpec.stability === "hidden") {
      excludedHiddenCount++;
      continue;
    }
    const rawName = fields.name ?? basename(dirname(file));
    const family = fields.family ?? (rawName.includes("/") ? rawName.split("/")[0] : "general");
    const skillName = rawName.includes("/") ? rawName.split("/").slice(1).join("/") : rawName;
    const canonicalName = `${family}/${skillName}`;
    entries.push({
      id: `skill:${canonicalName}`,
      family,
      card: `skill-${family}`,
      lang: "skill",
      kind: "skill",
      name: canonicalName,
      signature: `skill:${canonicalName}`,
      summary: fields.description ?? fields.summary ?? "",
      finds: (fields.finds ?? "")
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean),
      stability: stabilitySpec.stability,
      ...(stabilitySpec.experimentalFlavor
        ? { experimentalFlavor: stabilitySpec.experimentalFlavor }
        : {}),
      ...(stabilitySpec.diagnosticId ? { diagnosticId: stabilitySpec.diagnosticId } : {}),
      source: `${normalizePath(relative(repoRoot, file))}:1`,
    });
  }

  return { symbols: entries, excludedHiddenCount };
}

function renderCSharpDomainCard(
  cardId: string,
  symbols: SymbolEntry[],
  typesByFqn: Map<string, CsTypeDecl>,
  typesBySimpleName: Map<string, CsTypeDecl[]>,
): string {
  const namespaces = new Set<string>();
  const dtoFqns = new Set<string>();
  const cardTypeIds = new Set(symbols.filter((s) => s.kind === "type").map((s) => s.id));

  for (const s of symbols) {
    if (s.namespace) namespaces.add(s.namespace);
  }

  const queue: { fqn: string; depth: number }[] = [];
  for (const s of symbols) {
    if (s.kind === "type") {
      const fqn = s.id.slice("cs:".length);
      dtoFqns.add(fqn);
      queue.push({ fqn, depth: 1 });
    }
    for (const ref of s.referencedTypes ?? []) {
      const target = resolveCsType(
        ref,
        s.namespace ?? "",
        [...namespaces],
        typesByFqn,
        typesBySimpleName,
      );
      if (target) {
        namespaces.add(target.namespace);
        if (!dtoFqns.has(target.fqn)) {
          dtoFqns.add(target.fqn);
          queue.push({ fqn: target.fqn, depth: 1 });
        }
      }
    }
  }
  while (queue.length > 0) {
    const cur = queue.shift()!;
    if (cur.depth >= 2) continue;
    const decl = typesByFqn.get(cur.fqn);
    if (!decl) continue;
    for (const ref of decl.referencedTypes) {
      const target = resolveCsType(ref, decl.namespace, decl.usings, typesByFqn, typesBySimpleName);
      if (target) {
        namespaces.add(target.namespace);
        if (!dtoFqns.has(target.fqn)) {
          dtoFqns.add(target.fqn);
          queue.push({ fqn: target.fqn, depth: cur.depth + 1 });
        }
      }
    }
  }

  const primaryTitle = [...namespaces].find((n) => !n.startsWith("Pe.Shared.")) ?? cardId;
  const sortedUsings = [...namespaces].filter(Boolean).sort((a, b) => a.localeCompare(b));
  const lines: string[] = [
    `# Symbol Card: ${primaryTitle} (C#)`,
    ...sortedUsings.map((u) => `using ${u};`),
    "",
    "## Members",
  ];

  const memberSymbols = symbols.filter((s) => s.kind !== "type");
  const typeSymbols = symbols.filter((s) => s.kind === "type");

  for (const s of memberSymbols) {
    const badge =
      s.stability === "experimental"
        ? `[${s.stability}:${s.experimentalFlavor ?? "beta"}${s.diagnosticId ? `:${s.diagnosticId}` : ""}]`
        : `[${s.stability}]`;
    const sigs = s.signatures && s.signatures.length > 1 ? s.signatures : [s.signature];
    lines.push(`- **${s.name}** ${badge} (\`${s.id}\` · \`${s.source}\`)`);
    for (const sig of sigs) lines.push(`  sig: \`${sig}\``);
    const metaParts = [s.summary];
    if (s.example) metaParts.push(`ex: \`${s.example}\``);
    if (s.finds.length) metaParts.push(`finds: ${s.finds.join(", ")}`);
    lines.push(`  ${metaParts.join(" | ")}`);
  }

  lines.push("", "## Inlined DTOs");
  const orderedDtos = [...dtoFqns]
    .map((fqn) => typesByFqn.get(fqn))
    .filter((d): d is CsTypeDecl => Boolean(d))
    .sort((a, b) => a.simpleName.localeCompare(b.simpleName));
  for (const dto of orderedDtos) {
    const matchedSym = typeSymbols.find((s) => s.id === `cs:${dto.fqn}`);
    const nsTag = dto.namespace !== primaryTitle ? ` (${dto.namespace})` : "";
    const note = matchedSym ? ` — ${matchedSym.summary}` : "";
    const idPrefix = cardTypeIds.has(`cs:${dto.fqn}`) ? "" : "";
    lines.push(`${idPrefix}- \`${dto.shape}\`${nsTag}${note}`);
  }

  return lines.join("\n") + "\n";
}

function renderTsDomainCard(
  cardId: string,
  symbols: SymbolEntry[],
  dtoShapes: Map<string, string>,
): string {
  const pkgName = symbols[0]?.packageName ?? `@pe/${cardId}`;
  const lines: string[] = [
    `# Symbol Card: ${pkgName} (TypeScript)`,
    `import { ${symbols.map((s) => s.name).join(", ")} } from "${pkgName}";`,
    "",
    "## Exports",
  ];
  const referencedDtos = new Set<string>();
  for (const s of symbols) {
    const badge =
      s.stability === "experimental"
        ? `[${s.stability}:${s.experimentalFlavor ?? "beta"}]`
        : `[${s.stability}]`;
    lines.push(`- ${s.signature} ${badge} — ${s.summary}`);
    for (const r of s.referencedTypes ?? []) {
      if (dtoShapes.has(r)) referencedDtos.add(r);
    }
    if (s.kind === "type" && dtoShapes.has(s.name)) referencedDtos.add(s.name);
  }
  if (referencedDtos.size > 0) {
    lines.push("", "## Inlined DTOs");
    for (const name of [...referencedDtos].sort((a, b) => a.localeCompare(b))) {
      lines.push(`- ${dtoShapes.get(name)}`);
    }
  }
  return lines.join("\n") + "\n";
}

export function renderTopLevelMap(symbols: SymbolEntry[], cardSummaries: CardSummary[]): string {
  const byFamily = new Map<
    string,
    { skills: string[]; counts: Record<string, number>; cards: Set<string> }
  >();
  for (const s of symbols) {
    const cur = byFamily.get(s.family) ?? {
      skills: [],
      counts: { csharp: 0, ts: 0, "sdk-client": 0 },
      cards: new Set<string>(),
    };
    if (s.lang === "skill") cur.skills.push(s.name);
    else cur.counts[s.lang] = (cur.counts[s.lang] ?? 0) + 1;
    cur.cards.add(s.card);
    byFamily.set(s.family, cur);
  }
  const tokensByCard = new Map(cardSummaries.map((c) => [c.id, c.estTokens]));
  const lines = [
    "# Capability Map (Compiler-Derived)",
    "One line per family. Load a card for DTO-inlined signatures, examples, and source anchors.",
  ];
  for (const [family, info] of [...byFamily.entries()].sort((a, b) => a[0].localeCompare(b[0]))) {
    const parts: string[] = [];
    if (info.counts.csharp) parts.push(`${info.counts.csharp} C#`);
    if (info.counts.ts) parts.push(`${info.counts.ts} TS`);
    if (info.counts["sdk-client"]) parts.push(`${info.counts["sdk-client"]} SDK`);
    const cardsPart = [...info.cards]
      .sort()
      .map((c) => `${c} (~${tokensByCard.get(c) ?? 0} tok)`)
      .join(", ");
    const skillsPart = info.skills.length ? ` [skills: ${info.skills.join(", ")}]` : "";
    lines.push(
      `- ${family}: ${parts.join(", ") || "skills only"} · cards: ${cardsPart}${skillsPart}`,
    );
  }
  return lines.join("\n") + "\n";
}

export function renderCapabilityIdsDts(symbols: SymbolEntry[], cardIds: string[]): string {
  const uniqueIds = [...new Set(symbols.map((s) => s.id))].sort((a, b) => a.localeCompare(b));
  const uniqueCards = [...new Set(cardIds)].sort((a, b) => a.localeCompare(b));

  const idUnion =
    uniqueIds.length > 0
      ? uniqueIds.map((id) => `  | ${JSON.stringify(id)}`).join("\n")
      : "  never";
  const cardUnion =
    uniqueCards.length > 0
      ? uniqueCards.map((id) => `  | ${JSON.stringify(id)}`).join("\n")
      : "  never";

  return [
    "export type IndexedCapabilityId =",
    `${idUnion};`,
    "",
    "export type IndexedCardId =",
    `${cardUnion};`,
    "",
  ].join("\n");
}

function readGitCommit(repoRoot: string): string {
  try {
    return execFileSync("git", ["-C", repoRoot, "rev-parse", "HEAD"], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
  } catch {
    return "unknown";
  }
}

export function runExtractor(repoRoot: string): ExtractResult {
  const t0 = performance.now();

  const tCs0 = performance.now();
  const cs = extractCSharpProjects(repoRoot);
  const tCs = performance.now() - tCs0;

  const tTs0 = performance.now();
  const tsRes = extractAllTsPackages(repoRoot);
  const tTs = performance.now() - tTs0;

  const tSdk0 = performance.now();
  const sdkRes = extractSdkClient(repoRoot);
  const tSdk = performance.now() - tSdk0;

  const tSk0 = performance.now();
  const skillRes = extractSkills(repoRoot);
  const tSk = performance.now() - tSk0;

  const tGraph0 = performance.now();
  const csViolations = checkCSharpMonotonicStability(
    cs.typesByFqn,
    cs.typesBySimpleName,
    cs.memberChecks,
  );
  const violations: StabilityViolation[] = [...csViolations, ...tsRes.violations];
  const tGraph = performance.now() - tGraph0;

  const tRender0 = performance.now();
  const allSymbols = [...cs.symbols, ...tsRes.symbols, ...sdkRes.symbols, ...skillRes.symbols].sort(
    (a, b) => a.id.localeCompare(b.id),
  );

  const cards: Record<string, string> = { ...sdkRes.cards };
  const csByCard = new Map<string, SymbolEntry[]>();
  for (const s of cs.symbols) {
    const list = csByCard.get(s.card) ?? [];
    list.push(s);
    csByCard.set(s.card, list);
  }
  for (const [cardId, syms] of csByCard) {
    cards[cardId] = renderCSharpDomainCard(cardId, syms, cs.typesByFqn, cs.typesBySimpleName);
  }

  const tsByCard = new Map<string, SymbolEntry[]>();
  for (const s of tsRes.symbols) {
    const list = tsByCard.get(s.card) ?? [];
    list.push(s);
    tsByCard.set(s.card, list);
  }
  for (const [cardId, syms] of tsByCard) {
    cards[cardId] = renderTsDomainCard(
      cardId,
      syms,
      tsRes.dtoShapesByCard.get(cardId) ?? new Map(),
    );
  }

  const cardSummaries: CardSummary[] = Object.entries(cards)
    .sort((a, b) => a[0].localeCompare(b[0]))
    .map(([id, content]) => {
      const syms = allSymbols.filter((s) => s.card === id);
      const firstLine = content.split("\n")[0]?.replace(/^#\s*/, "") ?? id;
      const lang: SymbolLanguage =
        syms[0]?.lang ?? (id.startsWith("revit.") ? "sdk-client" : "csharp");
      return {
        id,
        title: firstLine,
        file: `cards/${id}.md`,
        lang,
        bytes: Buffer.byteLength(content, "utf8"),
        estTokens: estimateTokens(content),
        symbolCount: syms.length,
        symbolIds: syms.map((s) => s.id),
      };
    });

  const mapText = renderTopLevelMap(allSymbols, cardSummaries);
  const capabilityIdsDts = renderCapabilityIdsDts(
    allSymbols,
    cardSummaries.map((c) => c.id),
  );
  const tRender = performance.now() - tRender0;
  const total = performance.now() - t0;

  const excludedTotal =
    cs.excludedHiddenCount +
    tsRes.excludedHiddenCount +
    sdkRes.excludedHiddenCount +
    skillRes.excludedHiddenCount;

  return {
    output: {
      schemaVersion: 1,
      commit: readGitCommit(repoRoot),
      generatedAt: new Date().toISOString(),
      canonicalIdSpec: { ...CANONICAL_ID_SPEC },
      symbols: allSymbols,
      cards: cardSummaries,
      excludedHiddenCount: {
        csharp: cs.excludedHiddenCount,
        ts: tsRes.excludedHiddenCount,
        sdkClient: sdkRes.excludedHiddenCount,
        skills: skillRes.excludedHiddenCount,
        total: excludedTotal,
      },
      violations,
      timingsMs: {
        csharp: Number(tCs.toFixed(2)),
        ts: Number(tTs.toFixed(2)),
        sdkClient: Number(tSdk.toFixed(2)),
        skills: Number(tSk.toFixed(2)),
        stabilityGraph: Number(tGraph.toFixed(2)),
        render: Number(tRender.toFixed(2)),
        total: Number(total.toFixed(2)),
      },
    },
    mapText,
    cards,
    capabilityIdsDts,
  };
}

export function writeExtractOutputs(outDir: string, result: ExtractResult): void {
  mkdirSync(join(outDir, "cards"), { recursive: true });
  writeFileSync(join(outDir, "api.json"), JSON.stringify(result.output, null, 2) + "\n");
  writeFileSync(join(outDir, "capability-map.md"), result.mapText);
  writeFileSync(join(outDir, "indexed-capability-ids.d.ts"), result.capabilityIdsDts);
  for (const [name, content] of Object.entries(result.cards)) {
    writeFileSync(join(outDir, "cards", `${name}.md`), content);
  }
}

if (import.meta.main) {
  const repoRoot = resolve(import.meta.dirname, "../..");
  const outDir = join(repoRoot, "ts/.generated/api-index");
  const result = runExtractor(repoRoot);
  writeExtractOutputs(outDir, result);

  const summary = {
    outDir: normalizePath(relative(repoRoot, outDir)),
    commit: result.output.commit,
    symbolCount: result.output.symbols.length,
    excludedHiddenCount: result.output.excludedHiddenCount,
    cards: result.output.cards.map((c) => ({
      id: c.id,
      symbolCount: c.symbolCount,
      estTokens: c.estTokens,
      bytes: c.bytes,
    })),
    violationCount: result.output.violations.length,
    timingsMs: result.output.timingsMs,
  };
  console.log(JSON.stringify(summary, null, 2));

  if (result.output.violations.length > 0) {
    for (const v of result.output.violations) {
      console.error(
        `MONOTONIC STABILITY VIOLATION: ${v.from} (${v.fromStability}${v.fromFlavor ? `:${v.fromFlavor}` : ""}) -> ${v.to} (${v.toStability}${v.toFlavor ? `:${v.toFlavor}` : ""}) [${v.reason}] at ${v.source}`,
      );
    }
    process.exitCode = 1;
  }
}
