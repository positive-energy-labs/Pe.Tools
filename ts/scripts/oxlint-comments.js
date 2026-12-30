import { readFileSync, readdirSync, statSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import { isEffectEdge } from "./oxlint-effect-edge.js";

const repo = resolve(import.meta.dirname, "../..");

export const generatedSources = new Set([
  "dotnet/Pe.App/Host/PeRoutes.generated.cs",
  "ts/apps/host/src/product-executors.generated.ts",
  "ts/apps/web/src/routeTree.gen.ts",
  "ts/packages/host-contracts/src/agent/generated/command-axes.generated.ts",
  "ts/packages/host-contracts/src/vendor/generated/product.g.ts",
  "ts/packages/product-catalog/src/core-skills.generated.ts",
  "ts/packages/product-catalog/src/guides.generated.ts",
  "ts/packages/product-catalog/src/product-actions.generated.ts",
  "ts/packages/product-catalog/src/product-catalog.generated.ts",
  "ts/packages/product-catalog/src/product-contracts.generated.ts",
  "ts/packages/product-catalog/src/product-operations.generated.ts",
]);

function hasAnchor(markdown, anchor) {
  let fence;
  const headings = new Set();
  for (const line of markdown.split(/\r?\n/)) {
    const marker = /^ {0,3}(\x60{3,}|~{3,})/.exec(line)?.[1];
    if (fence) {
      if (marker?.startsWith(fence) && line.trim() === marker) fence = undefined;
      continue;
    }
    if (marker) {
      fence = marker;
      continue;
    }
    for (const tag of line.matchAll(/<a\s+(?:name|id)=["']([^"']+)["']/gi))
      if (tag[1] === anchor) return true;
    const heading = /^ {0,3}#{1,6}\s+(.+)$/.exec(line)?.[1];
    if (!heading) continue;
    const base = heading
      .replace(/\s+#+$/, "")
      .trim()
      .toLowerCase()
      .replace(/\[([^\]]+)\]\([^)]+\)/g, "$1")
      .replace(/<[^>]+>/g, "")
      .replace(/[^\p{L}\p{N}\p{M}_ -]/gu, "")
      .replaceAll(" ", "-");
    let slug = base;
    for (let n = 1; headings.has(slug); n++) slug = base + "-" + n;
    if (slug === anchor) return true;
    headings.add(slug);
  }
  return false;
}

function verifiedReference(ref) {
  if (/^https:\/\/[^\s\\]+$/.test(ref)) return URL.canParse(ref);
  const adr = /^ADR (\d{4})(#[^\s#]+)?$/.exec(ref);
  if (adr) {
    const file = readdirSync(join(repo, "docs/adr")).find(
      (name) => name.startsWith(adr[1] + "-") && name.endsWith(".md"),
    );
    return !!file && verifiedReference("docs/adr/" + file + (adr[2] ?? ""));
  }
  const local = /^((?:docs|dotnet|ts|build|tools)\/[^\s\\:#]+)(?:#([^\s#]+)|:([1-9]\d*))?$/.exec(
    ref,
  );
  if (!local) return false;
  const [, path, anchor, line] = local;
  if (path.split("/").some((part) => !part || part === "." || part === "..")) return false;
  const file = join(repo, path);
  if (!statSync(file, { throwIfNoEntry: false })?.isFile()) return false;
  if (anchor) return path.endsWith(".md") && hasAnchor(readFileSync(file, "utf8"), anchor);
  if (line)
    return (
      +line <=
      readFileSync(file, "utf8")
        .replace(/\r?\n$/, "")
        .split(/\r?\n/).length
    );
  return true;
}

function markerKind(raw) {
  const marker = /^\/\/ (FOOTGUN|TODO|SHIM): (\S.*)$/.exec(raw);
  if (!marker || [...raw].length > 160) return;
  const [, kind, message] = marker;
  const refs = /(?<![\w/])(?:ADR \d\S*|(?:docs|ts|dotnet|build|tools)\/\S+|https?:\/\/\S+)/g;
  let anchored = false;
  for (const match of message.matchAll(refs)) {
    const target = match[0].replace(/[.,;:)\]]+$/, "");
    if (!verifiedReference(target)) return;
    if (kind === "FOOTGUN" && match.index + match[0].length !== message.length) return;
    if (target.startsWith("docs/") || target.startsWith("ADR ")) anchored = true;
  }
  const condition = message.replace(refs, "");
  const date = /\b\d{4}-\d{2}-\d{2}\b/.exec(condition)?.[0];
  if (!/\p{L}/u.test(condition.replace(date ?? "", ""))) return;
  if (kind === "FOOTGUN" && !/\S\s+\S/.test(condition)) return;
  if (kind === "FOOTGUN" || anchored) return kind;
  if (date && Number.isFinite(Date.parse(date)) && new Date(date).toISOString().startsWith(date))
    return kind;
}

function directive(file, raw) {
  if (raw.startsWith("// effect-edge: "))
    return isEffectEdge(file.replace(/^ts\//, ""), raw.slice("// effect-edge: ".length));
  if (
    /^\/\/\/ <reference (?:path|lib|types|no-default-lib)=("[^"]+"|'[^']+')(?: (?:resolution-mode|preserve)=("[^"]+"|'[^']+'))*\s*\/>$/.test(
      raw,
    )
  )
    return true;
  if (raw.startsWith("// @ts-expect-error "))
    return (
      /\.(?:test|typecheck|spec)\.(?:tsx?|[mc]?js)$/.test(file) &&
      /^\S.{0,159}$/u.test(raw.slice("// @ts-expect-error ".length))
    );
  const body = /^\/\/ (.*)$|^\/\*\s*([^*].*?)\s*\*\/$/.exec(raw);
  if (!body) return false;
  const value = (body[1] ?? body[2]).replace(/ -- \S.{0,159}$/u, "");
  return (
    /^(?:eslint-disable-(?:next-line|line)|oxlint-disable-next-line) (?!all$)@?\w[\w-]*(?:\/\w[\w-]*)*$/.test(
      value,
    ) ||
    /^(?:prettier|oxfmt|@?vite)-ignore$/.test(value) ||
    /^(?:v8|c8|istanbul) ignore(?: (?:next(?: [1-9]\d*)?|start|stop|if|else|file))?$/.test(value) ||
    /^@jsxImportSource \S+$/.test(value)
  );
}

const EXPORTED_DOC_DECL_TYPES = new Set([
  "FunctionDeclaration",
  "ClassDeclaration",
  "TSInterfaceDeclaration",
  "TSTypeAliasDeclaration",
  "TSEnumDeclaration",
]);

function nodeStart(node) {
  return Array.isArray(node.range) ? node.range[0] : node.start;
}

export function collectPublicTsDocStarts(source, program, comments) {
  const declStarts = new Set();
  for (const stmt of program?.body ?? []) {
    if (stmt.type !== "ExportNamedDeclaration" || !stmt.declaration) continue;
    const decl = stmt.declaration;
    const isExportedConst = decl.type === "VariableDeclaration" && decl.kind === "const";
    if (!EXPORTED_DOC_DECL_TYPES.has(decl.type) && !isExportedConst) continue;
    declStarts.add(nodeStart(stmt));
    if (decl.type === "ClassDeclaration" && decl.body?.body) {
      for (const member of decl.body.body) {
        if (
          member.accessibility === "private" ||
          member.accessibility === "protected" ||
          member.key?.type === "PrivateIdentifier"
        )
          continue;
        declStarts.add(nodeStart(member));
      }
    }
    if (decl.type === "TSInterfaceDeclaration" && decl.body?.body) {
      for (const member of decl.body.body) declStarts.add(nodeStart(member));
    }
  }
  const allowed = new Set();
  for (const comment of comments) {
    const start = Array.isArray(comment.range) ? comment.range[0] : comment.start;
    const end = Array.isArray(comment.range) ? comment.range[1] : comment.end;
    const raw = source.slice(start, end);
    if (!raw.startsWith("/**") || !raw.endsWith("*/") || raw.length < 5 || raw.startsWith("/***"))
      continue;
    let cursor = end;
    while (cursor < source.length && /\s/.test(source[cursor])) cursor++;
    if (declStarts.has(cursor)) allowed.add(start);
  }
  return allowed;
}

export function commentKind(file, source, start, end, allowedDocStarts) {
  if (allowedDocStarts?.has(start)) return "docstring";
  const raw = source.slice(start, end).trimEnd();
  if (/[\r\n\u2028\u2029]/.test(raw)) return;
  if (!/\.cs$/i.test(file) && directive(file, raw)) return "directive";
  if (!raw.startsWith("// ")) return;
  const marker = markerKind(raw);
  if (marker) return marker;
  const before = source.slice(source.lastIndexOf("\n", start - 1) + 1, start);
  if (!before.trim() && verifiedReference(raw.slice(3))) return "link";
}

const allowlist = {
  meta: {
    type: "problem",
    schema: [],
    messages: {
      forbidden:
        "Comments are banned. Allowed: /** ... */ JSDoc immediately before an exported declaration; or on one line (<=160 chars): a tool directive, a // link to HTTPS/ADR/repo file, // FOOTGUN:, // TODO:, or // SHIM: with date or ADR.",
    },
  },
  create(context) {
    const file = relative(repo, context.filename).replaceAll("\\", "/");
    if (generatedSources.has(file)) return {};
    return {
      Program(program) {
        const { sourceCode } = context;
        const comments = sourceCode.getAllComments();
        const allowedDocStarts = collectPublicTsDocStarts(sourceCode.text, program, comments);
        for (const comment of comments) {
          const [start, end] = comment.range;
          if (start === 0 && sourceCode.text.startsWith("#!")) continue;
          if (!commentKind(file, sourceCode.text, start, end, allowedDocStarts))
            context.report({ node: comment, messageId: "forbidden" });
        }
      },
    };
  },
};

export default { meta: { name: "pe-comments" }, rules: { allowlist } };
