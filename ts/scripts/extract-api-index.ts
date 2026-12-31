import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { basename, dirname, join, relative, resolve } from "node:path";
import { performance } from "node:perf_hooks";
import ts from "typescript";

export type StabilityTier = "hidden" | "experimental" | "stable";
export type ExperimentalFlavor = "alpha" | "beta";
type Spec = [StabilityTier, ExperimentalFlavor?, string?];
type Lang = "csharp" | "ts" | "sdk-client" | "skill";
type Kind = "type" | "method" | "function" | "const" | "property" | "skill";
export type SymbolEntry = Record<
  "id" | "family" | "card" | "name" | "signature" | "summary" | "source",
  string
> &
  Partial<Record<"example" | "namespace" | "packageName" | "diagnosticId", string>> & {
    lang: Lang;
    kind: Kind;
    stability: "experimental" | "stable";
    experimentalFlavor?: ExperimentalFlavor;
    finds: string[];
    signatures?: string[];
    referencedTypes?: string[];
  };

const SKIP = /^(?:bin|obj|node_modules|dist|dist-installed|\.git|\.generated|\.artifacts)$/;
const ENT: Record<string, string> = { lt: "<", gt: ">", amp: "&", quot: '"' };
const STABLE: Spec = ["stable"];
const K = ts.SyntaxKind;
const NO_TRUNC = ts.TypeFormatFlags.NoTruncation;
export const estimateTokens = (s: string) => Math.ceil(s.length / 4);
const rank = ([s, f]: Spec) => (s === "hidden" ? 0 : s === "stable" ? 3 : f === "beta" ? 2 : 1);
const norm = (p: string) => p.replaceAll("\\", "/");
const flat = (s: string) => s.replace(/\s+/g, " ").trim();
const csv = (s = "") =>
  s
    .trim()
    .split(/\s*,\s*/)
    .filter(Boolean);
const uniq = <T>(xs: Iterable<T>) => [...new Set(xs)];
const push = <K, V>(m: Map<K, V[]>, k: K, v: V) => m.get(k)?.push(v) ?? m.set(k, [v]);
const loc = (r: string, sf: ts.SourceFile, n: ts.Node) =>
  `${norm(relative(r, sf.fileName))}:${sf.getLineAndCharacterOfPosition(n.getStart(sf)).line + 1}`;
const lsDirs = (d: string) => {
  const es = existsSync(d) ? readdirSync(d, { withFileTypes: true }) : [];
  return es.filter((e) => e.isDirectory()).map((e) => join(d, e.name));
};
const badge = (s: SymbolEntry) =>
  s.stability !== "experimental"
    ? "[stable]"
    : `[experimental:${s.experimentalFlavor ?? "beta"}${s.diagnosticId ? `:${s.diagnosticId}` : ""}]`;
const xml = (b: string, tag: string) => {
  const m = new RegExp(`<${tag}>([\\s\\S]*?)</${tag}>`, "i").exec(b);
  return m ? flat(m[1].replace(/&(lt|gt|amp|quot);/g, (_, k: string) => ENT[k] ?? "")) : undefined;
};

function parseSpec(raw?: string, diag?: string): Spec {
  const d = diag?.trim();
  const fl = (c: boolean): ExperimentalFlavor => (c ? "alpha" : "beta");
  if (d && /^PE_(ALPHA|BETA)_[A-Z0-9_]+$/.test(d)) return ["experimental", fl(d[3] === "A"), d];
  const n = (raw ?? "").trim().toLowerCase();
  if (n === "stable") return STABLE;
  if (/^(alpha|beta|experimental)$/.test(n)) return ["experimental", fl(n === "alpha"), d];
  return ["hidden"];
}

type SymMeta = [string, string, Lang, Kind];
type SymBody = [string, string, string, string[], string];
function sym(id: string, m: SymMeta, b: SymBody, [st, fl, dg]: Spec, opt?: Partial<SymbolEntry>) {
  const [family, card, lang, kind] = m;
  const [name, signature, summary, finds, source] = b;
  const stability = st as "experimental" | "stable";
  const c = { id, family, card, lang, kind, name, signature, summary, finds, stability, source };
  const s: SymbolEntry = { ...c, ...opt };
  if (fl) s.experimentalFlavor = fl;
  if (dg) s.diagnosticId = dg;
  if (!s.example) delete s.example;
  return s;
}

function mkViol(from: string, fs: Spec, to: string, tsS: Spec, reason: string, source: string) {
  const v = { from, fromStability: fs[0], to, toStability: tsS[0], reason, source };
  const fl = fs[1] ? { fromFlavor: fs[1] } : {};
  const tl = tsS[1] ? { toFlavor: tsS[1] } : {};
  return { ...v, ...fl, ...tl };
}
export type StabilityViolation = ReturnType<typeof mkViol>;

function walk(dir: string, pred: (p: string) => boolean): string[] {
  if (!existsSync(dir)) return [];
  const out: string[] = [];
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    const f = join(dir, e.name);
    if (e.isDirectory() && !SKIP.test(e.name)) out.push(...walk(f, pred));
    else if (e.isFile() && pred(f)) out.push(f);
  }
  return out;
}

function bfs<T>(seeds: Iterable<T>, next: (x: T) => Iterable<T>, maxD: number, skip?: Set<T>) {
  const out = new Map<T, number>();
  const q: [T, number][] = [];
  const add = (x: T, d: number) => !skip?.has(x) && !out.has(x) && (out.set(x, d), q.push([x, d]));
  for (const s of seeds) add(s, 1);
  for (let i = 0; i < q.length; i++)
    if (q[i][1] < maxD) for (const n of next(q[i][0])) add(n, q[i][1] + 1);
  return out;
}

type CsDecl = { fqn: string; ns: string; shape: string; spec: Spec; refs: string[]; us: string[] };
type CsCheck = [string, Spec, string, string[], string[], string];
type CsIdx = [Map<string, CsDecl>, Map<string, CsDecl[]>];
const RE_TYPE =
  /^(public|internal|private|protected)?\s*(?:static\s+|sealed\s+|readonly\s+|partial\s+|abstract\s+|ref\s+)*(record\s+struct|record\s+class|class|record|struct|interface|enum)\s+(\w+)(<[^>]+>)?/;
const RE_METH =
  /^public\s+(?:static\s+|virtual\s+|override\s+|async\s+|new\s+|unsafe\s+)*([\w<>?,\s()[\].]+?)\s+(\w+)(<[^>]+>)?\s*\(/;
const RE_PROP =
  /^public\s+(?:static\s+|readonly\s+|required\s+|virtual\s+|override\s+)*([\w<>?,\s()[\].]+?)\s+(\w+)\s*(?:\{|=>)/;
const RE_EXP = /\[(?:System\.Diagnostics\.CodeAnalysis\.)?Experimental\(\s*"([^"]+)"\s*\)/;
const deltaBrace = (s: string) => {
  const c = s.replace(/\/\/.*$|\/\*.*?\*\/|"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'/g, "");
  return (c.match(/\{/g)?.length ?? 0) - (c.match(/\}/g)?.length ?? 0);
};
const csIds = (s: string, gp: Set<string>) => {
  const m = s.replace(/\[[^\]]*\]|"[^"]*"/g, " ").match(/\b[A-Z]\w+\b/g) ?? [];
  return uniq(m.filter((n) => !gp.has(n)));
};

function readBal(ls: string[], i0: number, ch: string, max = 24, from = 0) {
  const raw = flat(ls.slice(i0, i0 + max).join(" "));
  for (let o = raw.indexOf(ch[0], from), k = o, d = 0; o >= 0 && k < raw.length; k++) {
    d += raw[k] === ch[0] ? 1 : raw[k] === ch[1] ? -1 : 0;
    if (d !== 0) continue;
    const s = flat(raw.slice(o, k + 1).replace(/\[(?:property:\s*)?[^\]]+\]\s*/g, ""));
    const tail = raw.slice(k + 1).replace(/(?:=>|\{|;)[\s\S]*$/, "");
    return [s.replace(/\(\s+/g, "(").replace(/\s+\)/g, ")"), tail.trim()] as const;
  }
  return [ch, ""] as const;
}

function csMeta(ls: string[], idx: number) {
  const docs: string[] = [];
  let diag: string | undefined;
  for (let k = idx - 1, attr = false; k >= 0; k--) {
    const t = ls[k].trim();
    if (!t) continue;
    if (t.startsWith("///")) docs.unshift(t.slice(3).trim());
    else if (RE_EXP.test(t)) diag = RE_EXP.exec(t)![1];
    else if (t.startsWith("[") || t.endsWith("]") || t.endsWith(")]") || attr)
      attr = !t.startsWith("[");
    else break;
  }
  const b = docs.join("\n");
  const spec = parseSpec(xml(b, "stability"), diag);
  return { sum: xml(b, "summary"), finds: csv(xml(b, "finds")), ex: xml(b, "example"), spec };
}
type CsMeta = ReturnType<typeof csMeta>;

function csShape(ls: string[], i0: number, k: string, nm: string, tp: string, gp: Set<string>) {
  const decl = ls[i0].trim();
  if (k === "enum") {
    const vals = csv(readBal(ls, i0, "{}", 20)[0].slice(1, -1)).join(", ");
    return { shape: `enum ${nm} { ${vals} }`, refs: [] as string[] };
  }
  if (k.includes("record") && decl.includes("(")) {
    const [p, t] = readBal(ls, i0, "()", 24);
    return { shape: `${k} ${nm}${tp}${p}${t ? ` ${t}` : ""}`, refs: csIds(`${p} ${t}`, gp) };
  }
  const head = decl.replace(/\{.*$|;\s*$/g, "").trim();
  const ms: string[] = [];
  const ctor = new RegExp(`^public\\s+${nm}\\s*\\(`);
  for (let i = i0, d = 0, ent = false; i < Math.min(ls.length, i0 + 90); i++) {
    const l = ls[i].trim();
    if (i > i0 && d === 1) {
      const pm = k !== "interface" && !l.includes("(") && ms.length < 10 ? RE_PROP.exec(l) : null;
      if (k === "interface" && l && !/^\/\/\/|^\[|^}$/.test(l)) ms.push(l.replace(/;\s*$/, ""));
      else if (pm) ms.push(`${pm[1].trim()} ${pm[2]}`);
      else if (ctor.test(l)) ms.push(`${nm}${readBal(ls, i, "()", 6)[0]}`);
    }
    d += deltaBrace(l);
    if (d > 0) ent = true;
    if (ent && d <= 0) break;
  }
  const h = head.replace(/^public\s+/, "");
  const hr = head.slice(Math.max(head.indexOf(":"), head.indexOf(" where ")) + 1);
  const shape = ms.length ? `${h} { ${ms.join("; ")}; }` : h;
  return { shape, refs: csIds(`${hr} ${ms.join(" ")}`, gp) };
}

function resolveCs(ref: string, ns: string, us: string[], [byFqn, byS]: CsIdx) {
  for (const c of [ns, ...us]) if (c && byFqn.has(`${c}.${ref}`)) return byFqn.get(`${c}.${ref}`);
  const arr = byS.get(ref);
  return arr?.length === 1 ? arr[0] : undefined;
}

export function extractCSharpProjects(repoRoot: string, dotnetDir?: string) {
  const dir = dotnetDir ?? join(repoRoot, "dotnet");
  const typesByFqn = new Map<string, CsDecl>();
  const typesBySimpleName = new Map<string, CsDecl[]>();
  const memberChecks: CsCheck[] = [];
  const symMap = new Map<string, SymbolEntry>();
  if (!existsSync(dir))
    return { symbols: [], excludedHiddenCount: 0, typesByFqn, typesBySimpleName, memberChecks };
  const csUs = (p: string) =>
    !existsSync(p)
      ? []
      : [...readFileSync(p, "utf8").matchAll(/<Using\s+Include="([^"]+)"\s*\/>/g)].map((m) => m[1]);
  const projs: [string, string[]][] = [];
  for (const d of lsDirs(dir)) {
    const b = basename(d);
    const cp = join(d, `${b}.csproj`);
    if (/^Pe\./.test(b) && !/\.Tests?$/i.test(b) && existsSync(cp)) projs.push([d, csUs(cp)]);
  }
  if (!projs.length) {
    const us = readdirSync(dir).flatMap((f) => (f.endsWith(".csproj") ? csUs(join(dir, f)) : []));
    projs.push([dir, us]);
  }
  let totalPublic = 0;
  for (const [pDir, pUs] of projs) {
    for (const file of walk(pDir, (p) => p.endsWith(".cs") && !/\.(?:g|generated)\.cs$/.test(p))) {
      const text = readFileSync(file, "utf8");
      const rel = norm(relative(repoRoot, file));
      const ls = text.split(/\r?\n/);
      const fUs = [...text.matchAll(/^(?:global\s+)?using\s+([\w.]+)\s*;/gm)].map((m) => m[1]);
      const us = [...pUs, ...fUs];
      let ns = "";
      let depth = 0;
      const st: { name: string; pub: boolean; at: number; gp: Set<string> }[] = [];
      const put = (
        id: string,
        k: Kind,
        [nm, sig, m, refs, ln]: [string, string, CsMeta, string[], number],
      ) => {
        const src = `${rel}:${ln}`;
        const prev = symMap.get(id);
        if (prev && k === "method") {
          prev.signatures = uniq([...(prev.signatures ?? [prev.signature]), sig]);
          prev.referencedTypes = uniq([...(prev.referencedTypes ?? []), ...refs]);
          prev.finds = uniq([...prev.finds, ...m.finds]);
        } else {
          const fm = /^Pe\.(?:(Shared\.RevitData|Revit)\.)?([^.]+)/.exec(ns);
          const fam = fm
            ? fm[2].toLowerCase()
            : ns.toLowerCase().replace(/[^a-z0-9]+/g, "-") || "csharp";
          const card = fm ? `${fm[1] === "Revit" ? "pe-revit-" : "pe-"}${fam}` : `cs-${fam}`;
          const opt = { example: m.ex, namespace: ns, referencedTypes: refs };
          const s = sym(id, [fam, card, "csharp", k], [nm, sig, m.sum!, m.finds, src], m.spec, opt);
          symMap.set(id, s);
        }
        memberChecks.push([id, m.spec, ns, us, refs, src]);
      };
      for (let i = 0; i < ls.length; i++) {
        const t = ls[i].trim();
        const d = deltaBrace(ls[i]);
        const nsM = /^namespace\s+([\w.]+)\s*(?:;|\{|$)/.exec(t);
        const tm = nsM || t.startsWith("//") ? null : RE_TYPE.exec(t);
        if (nsM) ns = nsM[1];
        else if (tm) {
          const [, acc, rk, name, tp = ""] = tm;
          const pub = acc === "public" && st.every((x) => x.pub);
          const tpIds = tp.match(/\b[A-Z]\w*\b/g) ?? [];
          const gp = new Set([...st.flatMap((x) => [...x.gp]), ...tpIds]);
          const path = [...st.map((x) => x.name), name].join(".");
          const fqn = ns ? `${ns}.${path}` : path;
          if (pub) {
            totalPublic++;
            const m = csMeta(ls, i);
            const { shape, refs } = csShape(ls, i, flat(rk), name, tp, gp);
            const ok = Boolean(m.sum && m.spec[0] !== "hidden");
            const decl: CsDecl = { fqn, ns, shape, spec: m.spec, refs, us };
            if (!typesByFqn.has(fqn) || ok) typesByFqn.set(fqn, decl);
            const curS = typesBySimpleName.get(name);
            if (!curS?.some((x) => x.fqn === fqn)) push(typesBySimpleName, name, decl);
            if (ok) put(`cs:${fqn}`, "type", [path, shape, m, refs, i + 1]);
          }
          if (t.includes("{") || ls[i + 1]?.trim().startsWith("{"))
            st.push({ name, pub, at: depth, gp });
        } else {
          const cur = st[st.length - 1];
          const mm =
            cur?.pub && depth === cur.at + 1 && !t.startsWith("//") ? RE_METH.exec(t) : null;
          if (mm && mm[2] !== cur!.name && !mm[1].trim().startsWith("operator")) {
            totalPublic++;
            const m = csMeta(ls, i);
            if (m.sum && m.spec[0] !== "hidden") {
              const [, rr, mn, mtp = ""] = mm;
              const ret = rr.trim();
              const [p, tail] = readBal(ls, i, "()", 14, Math.max(0, t.indexOf(`${mn}${mtp}(`)));
              const wh = tail.startsWith("where ") ? ` ${tail}` : "";
              const owner = st.map((x) => x.name).join(".");
              const gp = new Set([...cur!.gp, ...(mtp.match(/\b[A-Z]\w*\b/g) ?? [])]);
              const sig = `${owner}.${mn}${mtp}${p} -> ${ret}${wh}`;
              const id = `cs:${ns ? `${ns}.` : ""}${owner}.${mn}`;
              put(id, "method", [`${owner}.${mn}`, sig, m, csIds(`${ret} ${p} ${wh}`, gp), i + 1]);
            }
          }
        }
        depth += d;
        while (st.length && depth <= st[st.length - 1].at) st.pop();
      }
    }
  }
  const symbols = [...symMap.values()].sort((a, b) => a.id.localeCompare(b.id));
  const excludedHiddenCount = Math.max(0, totalPublic - symbols.length);
  return { symbols, excludedHiddenCount, typesByFqn, typesBySimpleName, memberChecks };
}

export function checkCSharpMonotonicStability(byFqn: CsIdx[0], byS: CsIdx[1], checks: CsCheck[]) {
  const out: StabilityViolation[] = [];
  const seen = new Set<string>();
  const idx: CsIdx = [byFqn, byS];
  for (const [id, spec, ns, us, refs, src] of checks) {
    if (spec[0] === "hidden") continue;
    for (const ref of refs) {
      const t = resolveCs(ref, ns, us, idx);
      const k = t ? `${id}->cs:${t.fqn}` : "";
      if (!t || `cs:${t.fqn}` === id || seen.has(k) || rank(spec) <= rank(t.spec)) continue;
      seen.add(k);
      const rsn = `signature references ${t.fqn} (${t.spec[0]})`;
      out.push(mkViol(id, spec, `cs:${t.fqn}`, t.spec, rsn, src));
    }
  }
  return out;
}

const TS_OPTS: ts.CompilerOptions = {
  target: ts.ScriptTarget.ESNext,
  module: ts.ModuleKind.ESNext,
  moduleResolution: ts.ModuleResolutionKind.Bundler,
  allowImportingTsExtensions: true,
  noEmit: true,
  skipLibCheck: true,
  strict: true,
};
const jTag = (s: ts.Symbol, k: string) => {
  const txt = s.getJsDocTags().find((x) => x.name === k)?.text;
  return txt
    ?.map((p) => p.text)
    .join("")
    .trim();
};
const unalias = (ch: ts.TypeChecker, s: ts.Symbol) =>
  s.flags & ts.SymbolFlags.Alias ? ch.getAliasedSymbol(s) : s;

function fmtTsDecl(d: ts.Declaration, sf: ts.SourceFile, ch: ts.TypeChecker) {
  if (ts.isTypeAliasDeclaration(d)) {
    const rhs = flat(d.type.getText(sf));
    const isIdx = /^\(typeof \w+\)\[(?:number|keyof typeof \w+)\]$/.test(rhs);
    const t = isIdx ? flat(ch.typeToString(ch.getTypeAtLocation(d), d, NO_TRUNC)) : rhs;
    return `type ${d.name.text} = ${t}`;
  }
  if (ts.isInterfaceDeclaration(d)) {
    const fs = d.members.map((m) => flat(m.getText(sf).replace(/\breadonly\s+|;\s*$/g, "")));
    const ext = d.heritageClauses?.map((h) => h.getText(sf)).join(" ") ?? "";
    return `interface ${d.name.text}${ext ? ` ${ext}` : ""} { ${fs.filter(Boolean).join("; ")} }`;
  }
  if (ts.isEnumDeclaration(d))
    return `enum ${d.name.text} { ${d.members.map((m) => flat(m.getText(sf))).join(", ")} }`;
  return flat(d.getText(sf));
}

function tsRefs(node: ts.Node, sf: ts.SourceFile) {
  const out = new Set<string>();
  const w = (n: ts.Node) => {
    const r = ts.isTypeReferenceNode(n) ? n.typeName.getText(sf) : "";
    if (/^[A-Z]/.test(r)) out.add(r);
    ts.forEachChild(n, w);
  };
  w(node);
  return [...out];
}

export function extractTsModule(
  root: string,
  entry: string | string[],
  pkg: string,
  fam: string,
  card: string,
  tsconfig?: string,
) {
  const files = Array.isArray(entry) ? entry : [entry];
  let opts = TS_OPTS;
  if (tsconfig && statSync(tsconfig, { throwIfNoEntry: false })?.isFile()) {
    const cfg = ts.readConfigFile(tsconfig, ts.sys.readFile).config;
    const parsed = ts.parseJsonConfigFileContent(cfg, ts.sys, dirname(tsconfig));
    opts = { ...parsed.options, noEmit: true, skipLibCheck: true };
  }
  const prog = ts.createProgram(files, opts);
  const ch = prog.getTypeChecker();
  const seen = new Set<ts.Symbol>();
  const pairs: [ts.Symbol, ts.Symbol][] = [];
  for (const f of files) {
    const sf = prog.getSourceFile(f);
    const mod = sf ? ch.getSymbolAtLocation(sf) : undefined;
    for (const exp of mod ? ch.getExportsOfModule(mod) : []) {
      const res = unalias(ch, exp);
      if (!seen.has(res)) {
        seen.add(res);
        pairs.push([exp, res]);
      }
    }
  }
  const symbols: SymbolEntry[] = [];
  const dtoShapes = new Map<string, string>();
  const stab = new Map<ts.Symbol, [string, Spec, string]>();
  let excludedHiddenCount = 0;
  for (const [exp, res] of pairs) {
    const decl = res.valueDeclaration ?? res.declarations?.[0];
    if (!decl) continue;
    const sf = decl.getSourceFile();
    const src = loc(root, sf, decl);
    const tag = (k: string) => jTag(res, k) ?? jTag(exp, k);
    const doc = (s: ts.Symbol) => ts.displayPartsToString(s.getDocumentationComment(ch)).trim();
    const sum = tag("summary") ?? (doc(res) || doc(exp) || undefined);
    const spec: Spec = sum ? parseSpec(tag("stability"), tag("diagnosticId")) : ["hidden"];
    const name = exp.getName();
    const id = `ts:${pkg}#${name}`;
    stab.set(res, [id, spec, src]);
    const dk = decl.kind;
    const isDto = [K.InterfaceDeclaration, K.TypeAliasDeclaration, K.EnumDeclaration].includes(dk);
    if (isDto && !dtoShapes.has(name)) dtoShapes.set(name, fmtTsDecl(decl, sf, ch));
    if (spec[0] === "hidden" || !sum) {
      excludedHiddenCount++;
      continue;
    }
    const type = ch.getTypeOfSymbolAtLocation(res, decl);
    const sigs = type.getCallSignatures();
    const isT = isDto || dk === K.ClassDeclaration;
    const k: Kind = sigs.length ? "function" : isT ? "type" : "const";
    const defSig = isDto
      ? dtoShapes.get(name)!
      : `${name}: ${ch.typeToString(type, decl, NO_TRUNC)}`;
    const sig = sigs.length ? `${name}${ch.signatureToString(sigs[0], decl, NO_TRUNC)}` : defSig;
    const finds = csv(tag("finds"));
    const opt = { example: tag("example"), packageName: pkg, referencedTypes: tsRefs(decl, sf) };
    symbols.push(sym(id, [fam, card, "ts", k], [name, sig, sum, finds, src], spec, opt));
  }
  const violations: StabilityViolation[] = [];
  for (const [, res] of pairs) {
    const from = stab.get(res);
    const decl = res.valueDeclaration ?? res.declarations?.[0];
    if (!from || from[1][0] === "hidden" || !decl) continue;
    const hit = new Set<string>();
    const sf = decl.getSourceFile();
    const chk = (s: ts.Symbol | undefined, rsn: string) => {
      const t = s ? unalias(ch, s) : undefined;
      const to = t && t !== res ? stab.get(t) : undefined;
      if (!to || hit.has(to[0]) || rank(from[1]) <= rank(to[1])) return;
      hit.add(to[0]);
      violations.push(mkViol(from[0], from[1], to[0], to[1], rsn, from[2]));
    };
    const w = (n: ts.Node) => {
      if (ts.isTypeReferenceNode(n))
        chk(ch.getSymbolAtLocation(n.typeName), `type ${n.typeName.getText(sf)}`);
      else if (ts.isIdentifier(n)) chk(ch.getSymbolAtLocation(n), `references ${n.text}`);
      ts.forEachChild(n, w);
    };
    w(decl);
  }
  return { symbols, dtoShapes, excludedHiddenCount, violations };
}

function extractAllTsPackages(repoRoot: string) {
  const sub = (p: string) => (existsSync(join(p, "package.json")) ? [p] : lsDirs(p));
  const tsDir = join(repoRoot, "ts");
  const dirs = [
    ...lsDirs(join(tsDir, "packages")),
    ...lsDirs(join(tsDir, "products")).flatMap(sub),
  ];
  const symbols: SymbolEntry[] = [];
  const dtoShapesByCard = new Map<string, Map<string, string>>();
  const violations: StabilityViolation[] = [];
  let excludedHiddenCount = 0;
  const srcP = (p: string) =>
    /\.(?:ts|tsx)$/.test(p) && !/\.(?:test|spec|typecheck|d|generated)\.(?:ts|tsx)$/.test(p);
  const expRe =
    /^export\s+(?:declare\s+)?(?:async\s+)?(?:function|const|let|class|interface|type|enum)\b/gm;
  for (const dir of dirs) {
    if (!existsSync(join(dir, "package.json"))) continue;
    const srcDirs = [join(dir, "src"), ...lsDirs(dir).map((d) => join(d, "src"))].filter(
      existsSync,
    );
    if (!srcDirs.length) continue;
    const pkg = JSON.parse(readFileSync(join(dir, "package.json"), "utf8"));
    const name: string = pkg.name ?? basename(dir);
    const short = name.replace(/^@pe\//, "");
    const files = srcDirs.flatMap((d) => walk(d, srcP));
    const texts = files.map((f) => readFileSync(f, "utf8"));
    if (!texts.some((t) => /@stability\b/.test(t))) {
      excludedHiddenCount += texts.reduce((n, t) => n + (t.match(expRe)?.length ?? 0), 0);
      continue;
    }
    const dot = pkg.exports?.["."];
    const dotP = typeof dot === "string" ? dot : (dot?.types ?? dot?.import ?? dot?.default);
    const cands = [
      dotP ? resolve(dir, dotP) : "",
      join(dir, "src/index.ts"),
      join(dir, "src/standalone.ts"),
    ];
    const root = cands.find((p) => p && existsSync(p));
    const cfg = existsSync(join(dir, "tsconfig.json")) ? join(dir, "tsconfig.json") : undefined;
    const fam = short.replace(/-(?:domain|contract|host|web)$/, "");
    const res = extractTsModule(repoRoot, root ? [root, ...files] : files, name, fam, short, cfg);
    symbols.push(...res.symbols);
    excludedHiddenCount += res.excludedHiddenCount;
    violations.push(...res.violations);
    dtoShapesByCard.set(short, res.dtoShapes);
  }
  return { symbols, dtoShapesByCard, excludedHiddenCount, violations };
}

export const SDK_CLIENT_ROLES = [
  "revit.sessions|Discover, match, start, stop, reset, and inspect Revit sessions.|listSessions getSessionStatus getSessionLogs startSession stopSession resetSession matchSession releaseSession listRevitInstalls getStatus ping|revit sessions, start revit, stop revit, match session, revit status",
  "revit.docs.open|List, open, reopen, clone, and reload Revit documents.|listDocs openDocument reopenDocument cloneDocument reloadDocument|open revit model, list open documents, clone model, reopen document, reload",
  "revit.docs.save|Save, fork, close documents and inspect holdings, changes, and unsynced work.|saveDocument saveFork closeDocument getDocumentHoldings getDocumentChanges listUnsyncedHeld|save revit model, save fork, close document, document changes, unsynced",
  "revit.seat|Acquire seat leases, inspect/dismiss Revit dialogs, focus, capture, and drive gestures.|seatStatus seatAcquire seatRelease seatDialogs seatRevits seatPress seatDismiss seatCapture seatFocus seatGesture|seat lease, revit dialog, dismiss dialog, focus window, seat capture",
  "revit.cloud|Search Autodesk Cloud (ACC/BIM 360) models, list recent/versions, probe SSO, download.|searchCloud listCloudRecent probeCloudSso listCloudVersions downloadCloudVersion|autodesk cloud, acc model, bim 360, cloud versions, download cloud",
  "revit.ops|Invoke, poll, cancel, reconcile Revit operations and watch document events.|invokeOp getOp cancelOp getClaim reconcileClaim subscribeEvents ackEvents watchEvents|invoke op, cancel op, reconcile claim, revit events, watch events",
].map((row) => {
  const [id, summary, m, f] = row.split("|");
  const [title, methods, finds] = [`${id} (@positive-energy/sdk-client)`, m.split(" "), csv(f)];
  return { id, title, summary, methods, finds };
});

type SdkRole = (typeof SDK_CLIENT_ROLES)[number];
type SdkEntry = [string, string, string[], string[]];
function renderSdkCard(role: SdkRole, entries: SdkEntry[], all: Map<string, [string, string[]]>) {
  const prune = (s: string, max: number) => {
    const o = s.indexOf("{");
    const c = s.lastIndexOf("}");
    if (o < 0 || c <= o) return s;
    const body = s.slice(o + 1, c);
    const fs = body.split(/\s*;\s*/).filter(Boolean);
    if (fs.length <= max) return s;
    return `${s.slice(0, o + 1)} ${fs.slice(0, max).join("; ")}; ... (+${fs.length - max} more) }`;
  };
  const next = (n: string) => (all.get(n)?.[1] ?? []).filter((r) => all.has(r));
  const pick = (i: 2 | 3) => entries.flatMap((e) => e[i]).filter((t) => all.has(t));
  const pSet = new Set(bfs(pick(2), next, 3).keys());
  const rMap = bfs(pick(3), next, 2, pSet);
  const ord: [string, boolean, number][] = [];
  for (const n of pSet) ord.push([n, false, 1]);
  for (const [n, d] of rMap) ord.push([n, true, d]);
  const mLines = entries.map(([sig, doc]) => {
    const s = doc.split(/(?<=\.)\s+/)[0] ?? "";
    return `- ${sig}${s ? ` — ${s.length <= 110 ? s : `${s.slice(0, 109)}…`}` : ""}`;
  });
  const imp =
    'run({member:"ts:@positive-energy/sdk-client#RevitAgentClient.METHOD",input}) or import {revit} from "@pe/revit" and call revit().METHOD(input). Pass named fields together for multi-argument calls. Host supplies operation options and session routing.' +
    (role.id === "revit.ops"
      ? " watchEvents returns one iterator result. invokeOp takes {opName,input,expectedFence?}."
      : "");
  const head = `# ${role.title}\n${role.summary}\n${imp}\nfinds: ${role.finds.join(", ")}\n\n## Methods\n${mLines.join("\n")}`;
  const render = (maxD: number, p2: boolean, p1?: number) => {
    const tLines: string[] = [];
    for (const [n, ret, d] of ord) {
      if (ret && d > maxD) continue;
      const sh = all.get(n)![0];
      tLines.push(`- ${ret && d >= 2 && p2 ? prune(sh, 6) : ret && p1 ? prune(sh, p1) : sh}`);
    }
    return `${head}\n\n## Types\n${tLines.join("\n")}\n`;
  };
  let card = render(2, false);
  for (const s of ["2,1", "1,1", "1,1,6", "1,1,4"]) {
    const [d, p2, p1] = s.split(",").map(Number);
    if (estimateTokens(card) > 1200) card = render(d, Boolean(p2), p1);
  }
  return card;
}

export function extractSdkClient(repoRoot: string) {
  const suf = "node_modules/@positive-energy/sdk-client/dist/client.d.ts";
  const roots = ["ts/apps/host", "ts/packages/host-contracts", "ts/packages/host-core", "ts"];
  const dts = roots.map((r) => join(repoRoot, r, suf)).find(existsSync);
  const symbols: SymbolEntry[] = [];
  if (!dts) return { symbols, cards: {} as Record<string, string>, excludedHiddenCount: 0 };
  const prog = ts.createProgram([dts], TS_OPTS);
  const ch = prog.getTypeChecker();
  const sf = prog.getSourceFile(dts)!;
  const all = new Map<string, [string, string[]]>();
  for (const f of prog.getSourceFiles()) {
    if (!f.fileName.includes("@positive-energy/sdk-client")) continue;
    f.forEachChild((n) => {
      if (!ts.isInterfaceDeclaration(n) && !ts.isTypeAliasDeclaration(n)) return;
      const shape = fmtTsDecl(n, f, ch);
      const isIf = ts.isInterfaceDeclaration(n);
      const refs = !isIf && !shape.includes("{") ? [] : tsRefs(isIf ? n : n.type, f);
      all.set(n.name.text, [shape, refs.filter((r) => r !== n.name.text)]);
    });
  }
  const byMethod = new Map(SDK_CLIENT_ROLES.flatMap((r) => r.methods.map((m) => [m, r] as const)));
  const roleEntries = new Map<string, SdkEntry[]>();
  let excludedHiddenCount = 0;
  const stripOpt =
    /\bsignal\?:\s*AbortSignal,\s*|,\s*signal\?:\s*AbortSignal|,\s*pipeName\?:\s*string|,\s*stateRoot\?:\s*string/g;
  sf.forEachChild((node) => {
    if (!ts.isClassDeclaration(node) || node.name?.text !== "RevitAgentClient") return;
    for (const m of node.members) {
      const mods = ts.canHaveModifiers(m) ? ts.getModifiers(m) : undefined;
      if (mods?.some((x) => x.kind === K.PrivateKeyword || x.kind === K.ProtectedKeyword)) continue;
      if (
        m.kind !== K.MethodDeclaration &&
        m.kind !== K.PropertyDeclaration &&
        m.kind !== K.GetAccessor
      )
        continue;
      const name = m.name?.getText(sf);
      if (!name) continue;
      const role = byMethod.get(name);
      if (!role) {
        excludedHiddenCount++;
        continue;
      }
      const r0 = flat(m.getText(sf).replace(/;\s*$/, "")).replace(/:\s*\(/, "(");
      const r1 = r0.replace(/\)\s*=>\s*/, "): ").replace(stripOpt, "");
      const sig = r1.replace(/\((?:signal\?:\s*AbortSignal|pipeName\?:\s*string)\)/g, "()");
      const docs = (m as { jsDoc?: ts.JSDoc[] }).jsDoc ?? [];
      const doc = flat(docs.map((d) => (typeof d.comment === "string" ? d.comment : "")).join(" "));
      const pFn =
        ts.isPropertyDeclaration(m) && m.type && ts.isFunctionTypeNode(m.type) ? m.type : undefined;
      const fn = ts.isMethodDeclaration(m) ? m : pFn;
      const pT = uniq(fn ? fn.parameters.flatMap((p) => (p.type ? tsRefs(p.type, sf) : [])) : []);
      const rT = fn?.type ? tsRefs(fn.type, sf) : [];
      const rid = role.id;
      push(roleEntries, rid, [sig, doc, pT, rT]);
      const nm = `RevitAgentClient.${name}`;
      const words = name.replace(/([A-Z])/g, " $1").toLowerCase();
      const vocabulary: Record<string, string> = {
        listSessions:
          "running frozen stuck loading responding spinning crash connect active stalled waiting sitting sits idle hung screen unresponsive reconnect",
        seatDialogs:
          "popup popups dialog box click warning approve popped addin security add-in dismiss blocked waiting stuck",
        getOp:
          "operation job finish finished done progress stopped timeout timed out halfway frozen spinning status receipt",
        getSessionLogs: "log crash crashed diagnostic failed error dies broken blank spinning",
        resetSession: "restart reconnect frozen recover unresponsive",
        startSession: "launch another clean start restart add-ins memory",
        stopSession: "close quit exit",
        openDocument: "open local detached copy model version restore experiment alternative try",
        saveDocument: "save synchronize sync central",
      };
      const finds = [words.trim(), ...role.finds, ...(vocabulary[name]?.split(" ") ?? [])];
      const id = `ts:@positive-energy/sdk-client#${nm}`;
      const opt = {
        packageName: "@positive-energy/sdk-client",
        referencedTypes: uniq([...pT, ...rT]),
      };
      const sum = doc || `${rid}: ${name}`;
      const src = loc(repoRoot, sf, m);
      const s = sym(
        id,
        [rid, rid, "sdk-client", "method"],
        [nm, sig, sum, finds, src],
        STABLE,
        opt,
      );
      symbols.push(s);
    }
  });
  const rc = (r: SdkRole) => [r.id, renderSdkCard(r, roleEntries.get(r.id) ?? [], all)] as const;
  return { symbols, cards: Object.fromEntries(SDK_CLIENT_ROLES.map(rc)), excludedHiddenCount };
}

export function extractSkills(repoRoot: string, rootsOverride?: string[]) {
  const def = ["ts/packages", "ts/products", "ts/apps", "dotnet", ".agents/skills"].map((r) =>
    join(repoRoot, r),
  );
  const files = (rootsOverride ?? def).flatMap((r) => walk(r, (p) => basename(p) === "SKILL.md"));
  const out: SymbolEntry[] = [];
  let excludedHiddenCount = 0;
  for (const file of files) {
    const fm = /^---\r?\n([\s\S]*?)\r?\n---/.exec(readFileSync(file, "utf8"));
    if (!fm) continue;
    const f: Record<string, string> = {};
    for (const l of fm[1].split(/\r?\n/)) {
      const i = l.indexOf(":");
      if (i > 0) f[l.slice(0, i).trim()] = l.slice(i + 1).trim();
    }
    if (file.startsWith(join(repoRoot, ".agents/skills")) && f.scope !== "core") continue;
    const spec: Spec = f.stability ? parseSpec(f.stability, f.diagnosticId) : STABLE;
    if (spec[0] === "hidden") {
      excludedHiddenCount++;
      continue;
    }
    const raw = f.name ?? basename(dirname(file));
    const fam = f.family ?? (raw.includes("/") ? raw.split("/")[0] : "general");
    const canon = `${fam}/${raw.includes("/") ? raw.split("/").slice(1).join("/") : raw}`;
    const id = `skill:${canon}`;
    const sum = f.description ?? f.summary ?? "";
    const src = `${norm(relative(repoRoot, file))}:1`;
    const finds = csv(f.finds);
    out.push(sym(id, [fam, `skill-${fam}`, "skill", "skill"], [canon, id, sum, finds, src], spec));
  }
  return { symbols: out, excludedHiddenCount };
}

function renderCsCard(cid: string, syms: SymbolEntry[], idx: CsIdx) {
  const [byFqn] = idx;
  const nsSet = new Set(syms.map((s) => s.namespace).filter((n): n is string => Boolean(n)));
  const res = (rs: string[], ns: string, us: string[]) =>
    rs.map((r) => resolveCs(r, ns, us, idx)?.fqn).filter((x): x is string => Boolean(x));
  const seeds = syms.flatMap((s) => {
    const base = res(s.referencedTypes ?? [], s.namespace ?? "", [...nsSet]);
    return s.kind === "type" ? [s.id.slice(3), ...base] : base;
  });
  const next = (f: string) => {
    const d = byFqn.get(f);
    return d ? res(d.refs, d.ns, d.us) : [];
  };
  const dtos = [...bfs(seeds, next, 2).keys()].map((f) => byFqn.get(f)!).filter(Boolean);
  dtos.forEach((d) => nsSet.add(d.ns));
  dtos.sort((a, b) => a.fqn.split(".").pop()!.localeCompare(b.fqn.split(".").pop()!));
  const primary = [...nsSet].find((n) => !n.startsWith("Pe.Shared.")) ?? cid;
  const usLines = [...nsSet].sort().map((u) => `using ${u};`);
  const lines = [`# Symbol Card: ${primary} (C#)`, ...usLines, "", "## Members"];
  for (const s of syms) {
    if (s.kind === "type") continue;
    const meta = [s.summary];
    if (s.example) meta.push(`ex: \`${s.example}\``);
    if (s.finds.length) meta.push(`finds: ${s.finds.join(", ")}`);
    const sigs = (s.signatures ?? [s.signature]).map((x) => `  sig: \`${x}\``);
    const hdr = `- **${s.name}** ${badge(s)} (\`${s.id}\` · \`${s.source}\`)`;
    lines.push(hdr, ...sigs, `  ${meta.join(" | ")}`);
  }
  lines.push("", "## Inlined DTOs");
  for (const d of dtos) {
    const note = syms.find((x) => x.id === `cs:${d.fqn}`)?.summary;
    const nsTag = d.ns !== primary ? ` (${d.ns})` : "";
    lines.push(`- \`${d.shape}\`${nsTag}${note ? ` — ${note}` : ""}`);
  }
  return `${lines.join("\n")}\n`;
}

function renderTsCard(cid: string, syms: SymbolEntry[], dtos: Map<string, string>) {
  const pkg = syms[0]?.packageName ?? `@pe/${cid}`;
  const refs = syms.flatMap((s) => [...(s.referencedTypes ?? []), s.name]);
  const used = uniq(refs.filter((n) => dtos.has(n))).sort();
  const rows = syms.map((s) => `- ${s.signature} ${badge(s)} — ${s.summary}`);
  const imp = `import { ${syms.map((s) => s.name).join(", ")} } from "${pkg}";`;
  const lines = [`# Symbol Card: ${pkg} (TypeScript)`, imp, "", "## Exports", ...rows];
  if (used.length) lines.push("", "## Inlined DTOs", ...used.map((n) => `- ${dtos.get(n)}`));
  return `${lines.join("\n")}\n`;
}

type HostOp = Record<"key" | "description" | "request" | "response", string> &
  Partial<Record<"displayName" | "effect" | "needs", string>> & {
    card?: boolean;
    searchTerms?: string[];
    examples?: string[];
  };

export function extractHostOperations(repoRoot: string, idx: CsIdx) {
  const file = join(repoRoot, "ts/packages/host-contracts/scripts/members.json");
  if (!existsSync(file))
    return { symbols: [] as SymbolEntry[], cards: {} as Record<string, string> };
  const [byFqn, bySimple] = idx;
  const text = readFileSync(file, "utf8");
  const srcLines = text.split(/\r?\n/);
  const symbols: SymbolEntry[] = [];
  const cards: Record<string, string> = {};
  const next = (f: string) => {
    const d = byFqn.get(f);
    return d ? d.refs.flatMap((r) => resolveCs(r, d.ns, d.us, idx)?.fqn ?? []) : [];
  };
  for (const op of JSON.parse(text) as HostOp[]) {
    if (!op.card) continue;
    const [eff, needs, ex] = [
      op.effect ?? "Read",
      op.needs ?? "document",
      op.examples?.[0] ?? "{}",
    ];
    const noDoc = needs === "nothing" || needs === "session";
    const openDoc = needs.startsWith("family")
      ? "open family document"
      : needs.startsWith("project")
        ? "open project document"
        : "open document";
    const isRead = (eff === "Read" || eff === "TransactRead") && op.key !== "scripting.execute";
    const tgt = noDoc ? '{ kind: "session", session }' : '{ kind: "document", key: documentKey }';
    const k = JSON.stringify(op.key);
    const call = isRead
      ? `host("operation.call", { body: { key: ${k}, request: ${ex} } }) // run()${noDoc ? "" : ` with documentKey set to an ${openDoc}`}`
      : `const id = crypto.randomUUID();\nawait host("actions.admit", { body: { id, key: ${k}, target: ${tgt}, input: ${ex} } });\nawait host("actions.read", { query: { id, wait: "30000" } }); // commit run`;
    const seeds = [op.request, op.response].flatMap((n) => bySimple.get(n)?.[0]?.fqn ?? []);
    const dtos = [...bfs(seeds, next, 4).keys()]
      .flatMap((f) => byFqn.get(f) ?? [])
      .filter((d) => /^(?:record|enum) /.test(d.shape) || seeds.includes(d.fqn))
      .sort((a, b) => a.fqn.split(".").pop()!.localeCompare(b.fqn.split(".").pop()!));
    const ln = Math.max(1, srcLines.findIndex((l) => l.includes(`"key": ${k}`)) + 1);
    const finds = uniq([op.key, ...(op.searchTerms ?? [])]);
    const sig = `${op.key}(${op.request}) -> ${op.response}`;
    const src = `ts/packages/host-contracts/scripts/members.json:${ln}`;
    symbols.push(
      sym(
        `op:${op.key}`,
        [op.key.split(".")[0] || "host", op.key, "ts", "function"],
        [op.key, sig, op.displayName ?? op.description, finds, src],
        STABLE,
      ),
    );
    const dtoBlock = dtos.length
      ? `\n\n## DTOs\n${dtos.map((d) => `- \`${d.shape}\``).join("\n")}`
      : "";
    cards[op.key] =
      `# Operation Card: ${op.key}\n${op.description}\nEffect: ${eff} · Needs: ${needs}\n\n## Call\n\`\`\`ts\nimport { host } from "@pe/sdk";\n${call}\n\`\`\`${dtoBlock}\n`;
  }
  return { symbols, cards };
}

export function runExtractor(repoRoot: string) {
  const t0 = performance.now();
  const cs = extractCSharpProjects(repoRoot);
  const tsRes = extractAllTsPackages(repoRoot);
  const sdkRes = extractSdkClient(repoRoot);
  const skillRes = extractSkills(repoRoot);
  const csIdx: CsIdx = [cs.typesByFqn, cs.typesBySimpleName];
  const opRes = extractHostOperations(repoRoot, csIdx);
  const csV = checkCSharpMonotonicStability(cs.typesByFqn, cs.typesBySimpleName, cs.memberChecks);
  const violations = [...csV, ...tsRes.violations];
  const allSyms = [
    ...cs.symbols,
    ...tsRes.symbols,
    ...sdkRes.symbols,
    ...skillRes.symbols,
    ...opRes.symbols,
  ];
  const symbols = allSyms.sort((a, b) => a.id.localeCompare(b.id));
  const cards: Record<string, string> = { ...sdkRes.cards, ...opRes.cards };
  const byCard = new Map<string, SymbolEntry[]>();
  for (const s of [...cs.symbols, ...tsRes.symbols]) push(byCard, s.card, s);
  for (const [id, syms] of byCard) {
    cards[id] =
      syms[0].lang === "csharp"
        ? renderCsCard(id, syms, csIdx)
        : renderTsCard(id, syms, tsRes.dtoShapesByCard.get(id) ?? new Map());
  }
  const cardEntries = Object.entries(cards).sort((a, b) => a[0].localeCompare(b[0]));
  const cardSummaries = cardEntries.map(([id, text]) => {
    const syms = symbols.filter((s) => s.card === id);
    const title = text.split("\n")[0]?.replace(/^#\s*/, "") ?? id;
    const [file, lang] = [`cards/${id}.md`, syms[0]?.lang ?? "sdk-client"];
    const [bytes, estTokens] = [Buffer.byteLength(text, "utf8"), estimateTokens(text)];
    const [symbolCount, symbolIds] = [syms.length, syms.map((s) => s.id)];
    return { id, title, file, lang, bytes, estTokens, symbolCount, symbolIds };
  });
  const tok = new Map(cardSummaries.map((c) => [c.id, c.estTokens]));
  const byFam = new Map<string, SymbolEntry[]>();
  for (const s of symbols) push(byFam, s.family, s);
  const mapRows: string[] = [];
  for (const [fam, list] of [...byFam].sort((a, b) => a[0].localeCompare(b[0]))) {
    const cnt: string[] = [];
    for (const p of ["csharp:C#", "ts:TS", "sdk-client:SDK"]) {
      const [l, lbl] = p.split(":");
      const n = list.filter((s) => s.lang === l).length;
      if (n) cnt.push(`${n} ${lbl}`);
    }
    const cs0 = uniq(list.filter((s) => s.lang !== "skill").map((s) => s.card)).sort();
    const cList = cs0.map((c) => `${c} (~${tok.get(c) ?? 0} tok)`).join(", ");
    const sk = list.filter((s) => s.lang === "skill").map((s) => s.id);
    const skTxt = sk.length ? ` [skills: ${sk.join(", ")}]` : "";
    mapRows.push(
      `- ${fam}: ${cnt.join(", ") || "skills only"}${cList ? " · cards: " + cList : ""}${skTxt}`,
    );
  }
  const hdr =
    "# Capability Map (Compiler-Derived)\nOne line per family. Load a card for DTO-inlined signatures, examples, and source anchors.";
  const mapText = `${hdr}\n${mapRows.join("\n")}\n`;
  const union = (xs: string[]) => {
    const ys = uniq(xs).sort();
    return ys.length ? ys.map((i) => `  | ${JSON.stringify(i)}`).join("\n") : "  never";
  };
  const capT = `export type IndexedCapabilityId =\n${union(symbols.map((s) => s.id))};`;
  const cardT = `export type IndexedCardId =\n${union(cardSummaries.map((c) => c.id))};`;
  const capabilityIdsDts = `${capT}\n\n${cardT}\n`;
  let commit = "unknown";
  try {
    const opts = { encoding: "utf8" as const, stdio: ["ignore", "pipe", "ignore"] as const };
    commit = execFileSync("git", ["-C", repoRoot, "rev-parse", "HEAD"], opts).trim();
  } catch {}
  const [c, t, s, k] = [cs, tsRes, sdkRes, skillRes].map((x) => x.excludedHiddenCount);
  const excludedHiddenCount = { csharp: c, ts: t, sdkClient: s, skills: k, total: c + t + s + k };
  const timingsMs = { total: Number((performance.now() - t0).toFixed(2)) };
  const headMeta = { schemaVersion: 1 as const, commit, generatedAt: new Date().toISOString() };
  const restMeta = { cards: cardSummaries, excludedHiddenCount, violations, timingsMs };
  const output = { ...headMeta, symbols, ...restMeta, mapText, cardText: cards };
  return { output, mapText, cards, capabilityIdsDts };
}

if (import.meta.main) {
  await import("../packages/host-contracts/scripts/member-contracts.ts");
  const repoRoot = resolve(import.meta.dirname, "../..");
  const outDir = join(repoRoot, "ts/.generated/api-index");
  const res = runExtractor(repoRoot);
  mkdirSync(join(outDir, "cards"), { recursive: true });
  writeFileSync(join(outDir, "api.json"), `${JSON.stringify(res.output, null, 2)}\n`);
  writeFileSync(join(outDir, "capability-map.md"), res.mapText);
  writeFileSync(join(outDir, "indexed-capability-ids.d.ts"), res.capabilityIdsDts);
  for (const [k, v] of Object.entries(res.cards))
    writeFileSync(join(outDir, "cards", `${k}.md`), v);
  const { commit, symbols, excludedHiddenCount, cards, violations, timingsMs } = res.output;
  const cs = cards.map((c) => `${c.id}(${c.symbolCount}s,${c.estTokens}t)`);
  const a = { outDir: norm(relative(repoRoot, outDir)), commit, symbols: symbols.length };
  const b = { excludedHiddenCount, violations: violations.length, timingsMs, cards: cs };
  console.log(JSON.stringify({ ...a, ...b }, null, 2));
  for (const v of violations)
    console.error(`VIOLATION ${v.from} -> ${v.to} [${v.reason}] ${v.source}`);
  if (violations.length) process.exitCode = 1;
}
