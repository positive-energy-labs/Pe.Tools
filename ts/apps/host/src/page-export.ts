import {
  maskKnownSecretsInText,
  maskSerializedSecrets,
} from "@pe/host-contracts/agent/diagnostic-redaction";
import { stateKind } from "@pe/host-contracts/kinds";
import { readFile, realpath } from "node:fs/promises";
import { dirname, extname, join, resolve } from "node:path";
import {
  defaultTreeAdapter,
  html as parse5Html,
  parse,
  parseFragment,
  serialize,
  serializeOuter,
  type DefaultTreeAdapterMap,
} from "parse5";
import { z } from "zod";
import {
  artifactRelative,
  PAGE_MEDIA,
  sha256Hex as sha,
  validatePageHtml,
  writeArtifact,
} from "./page-artifacts.ts";

const pageExportKind = stateKind({
  schema: z.string(),
  place: (_sha: string) => "Page export",
  segments: (sha: string) => [`${sha}.html`],
});

export type PageExportInput = {
  directory: string;
  /** Where the export is kept: the Page's machine-state folder, never the Page's own folder in a home. */
  exports: import("@pe/host-contracts/kinds").StateDirectory;
  page: string;
  exportedAt: string;
  document: unknown;
  events: readonly unknown[];
  /** Only host-owned presentation libraries; never the live pe.js doors. */
  library(path: string): Promise<string>;
};
type PinnedFile = { path: string; sha256: string };
type HtmlNode = DefaultTreeAdapterMap["node"];
type HtmlElement = DefaultTreeAdapterMap["element"];
type HtmlParent = DefaultTreeAdapterMap["parentNode"];
type HtmlChild = DefaultTreeAdapterMap["childNode"];
const FORBIDDEN_TAGS = new Set(["base", "iframe", "object", "embed"]);
const DROP_LINK_RELS = new Set([
  "preload",
  "modulepreload",
  "prefetch",
  "preconnect",
  "dns-prefetch",
]);
const CSP =
  "default-src 'none'; script-src 'unsafe-inline' data:; style-src 'unsafe-inline' data:; img-src data:; font-src data:; media-src data:; connect-src 'none'; form-action 'none'";
const isElement = (node: HtmlNode): node is HtmlElement => "tagName" in node;
const isTemplate = (node: HtmlElement): node is DefaultTreeAdapterMap["template"] =>
  node.tagName === "template" && "content" in node;
const findTag = (parent: HtmlParent | undefined, tag: string) =>
  parent?.childNodes.find((n): n is HtmlElement => isElement(n) && n.tagName === tag);
const attr = (el: HtmlElement, name: string) => el.attrs.find((a) => a.name === name);
const setAttr = (el: HtmlElement, name: string, value: string) => {
  const existing = attr(el, name);
  if (existing) existing.value = value;
  else el.attrs.push({ name, value });
};
const textOf = (el: HtmlElement) =>
  el.childNodes.map((child) => ("value" in child ? child.value : "")).join("");
const element = (tag: string, attrs: { name: string; value: string }[] = [], text?: string) => {
  const el = defaultTreeAdapter.createElement(tag, parse5Html.NS.HTML, attrs);
  if (text !== undefined) defaultTreeAdapter.insertText(el, text);
  return el;
};
const insertNodes = (parent: HtmlParent, index: number, nodes: HtmlChild[]) => {
  for (const node of nodes) node.parentNode = parent;
  parent.childNodes.splice(index, 0, ...nodes);
};
const safeScript = (value: string) => value.replace(/<\/script/gi, "<\\/script");
const safeStyle = (value: string) => value.replace(/<\/style/gi, "<\\/style");
const safeJson = (value: unknown) =>
  maskSerializedSecrets(JSON.stringify(value)).replace(/</g, "\\u003c");
const replaceAsync = async (
  source: string,
  pattern: RegExp,
  replace: (match: RegExpMatchArray) => Promise<string>,
) => {
  const matches = [...source.matchAll(pattern)];
  let result = "",
    at = 0;
  for (const match of matches) {
    const index = match.index ?? 0;
    result += source.slice(at, index) + (await replace(match));
    at = index + match[0].length;
  }
  return result + source.slice(at);
};

/** Pin the source graph and a host-stamped event log into one network-independent presentation. */
/** Offline-only Page runtime embedded solely into standalone HTML exports. */
export const OFFLINE_PAGE_RUNTIME = `function offlinePage(exported) {
  let mounted = false;
  const pe = {
    exported,
    page: exported.page,
    doc: exported.document?.key ?? null,
    kitReady: Promise.resolve(null),
    target: async () => exported.document && { title: exported.document.title },
    state: async ({ reduce, base, render = () => {}, local = [] }) => {
      if (mounted) throw Error("pe.state may be called only once per Page");
      mounted = true;
      const k = { state: base };
      let seq = 0;
      for (const row of exported.events) {
        if (row.seq <= seq) continue;
        k.state = reduce(k.state, row.event, { origin: row.origin, seq: row.seq, at: row.at });
        seq = row.seq;
      }
      render(k.state);
      k.fire = (event) => {
        if (event.type === "nav" || local.includes(event.type)) {
          const next = reduce(k.state, event, { origin: "page", seq, at: new Date().toISOString() });
          if (next === k.state) return false;
          k.state = next;
          render(k.state);
          return true;
        }
        return Promise.reject(Error("An exported Page cannot append events"));
      };
      return k;
    },
  };
  return pe;
}`;

export async function exportPage(input: PageExportInput) {
  const root = await realpath(input.directory);
  const files = new Map<string, PinnedFile>();
  const inside = (path: string) => artifactRelative(root, path);
  const pin = (path: string, bytes: string | Uint8Array) => {
    files.set(path, { path, sha256: sha(bytes) });
    return bytes;
  };
  const local = async (url: string, from: string) => {
    if (/^(?:[a-z][a-z\d+.-]*:|\/\/|\/)/i.test(url))
      throw Error(`Page export has an unsupported external dependency: ${url}`);
    const path = resolve(dirname(from), decodeURIComponent(url.split(/[?#]/)[0]!));
    const name = inside(path);
    if (name.split("/").some((part) => part.startsWith(".")))
      throw Error(`Page export refuses a private dependency: ${url}`);
    const actual = await realpath(path);
    const actualName = inside(actual); // A local symlink does not authorize bytes outside the Page.
    if (actualName.split("/").some((part) => part.startsWith(".")))
      throw Error(`Page export refuses a private dependency: ${url}`);
    const bytes = await readFile(actual);
    pin(name, bytes);
    return { path, bytes };
  };
  const hostLibrary = async (url: string) => {
    const text = await input.library(url);
    pin(url, text);
    return text;
  };
  const data = async (url: string, from: string) => {
    if (/^(?:data:|#)/i.test(url)) return url;
    const { path, bytes } = await local(url, from);
    return `data:${PAGE_MEDIA[extname(path).toLowerCase()]?.split(";")[0] ?? "application/octet-stream"};base64,${bytes.toString("base64")}`;
  };
  const css = async (source: string, from: string, chain: string[] = []): Promise<string> => {
    if (chain.includes(from))
      throw Error(`Page export has an unsupported CSS import cycle: ${from}`);
    let text = await replaceAsync(
      source,
      /@import\s+(?:url\(\s*)?["']([^"']+)["']\s*\)?\s*([^;]*);/gi,
      async (m) => {
        const dependency = await local(m[1]!, from);
        const imported = await css(dependency.bytes.toString("utf8"), dependency.path, [
          ...chain,
          from,
        ]);
        return m[2]!.trim() ? `@media ${m[2]}{${imported}}` : imported;
      },
    );
    if (/@import\b/i.test(text)) throw Error("Page export has an unsupported CSS @import form");
    text = await replaceAsync(
      text,
      /url\(\s*(?:"([^"]*)"|'([^']*)'|([^\s)]+))\s*\)/gi,
      async (m) => `url("${await data(m[1] ?? m[2] ?? m[3]!, from)}")`,
    );
    return text;
  };
  const modules = new Map<string, string>();
  const javascript = async (
    source: string,
    from: string,
    chain: string[] = [],
  ): Promise<string> => {
    if (chain.includes(from))
      throw Error(`Page export has an unsupported module import cycle: ${from}`);
    const dependency = async (url: string) => {
      const file = await local(url, from);
      let encoded = modules.get(file.path);
      if (!encoded) {
        encoded = `data:text/javascript;base64,${Buffer.from(await javascript(file.bytes.toString("utf8"), file.path, [...chain, from])).toString("base64")}`;
        modules.set(file.path, encoded);
      }
      return encoded;
    };
    let text = await replaceAsync(
      source,
      /\b(import|export)\s+((?:[^;\n]*?\s+from\s*)?)["']([^"']+)["']/g,
      async (m) => `${m[1]} ${m[2]}${JSON.stringify(await dependency(m[3]!))}`,
    );
    text = await replaceAsync(
      text,
      /\bimport\(\s*["']([^"']+)["']\s*\)/g,
      async (m) => `import(${JSON.stringify(await dependency(m[1]!))})`,
    );
    if (/\bimport\s*\((?!\s*["'])/.test(text) || /\bimport\.meta\b/.test(text))
      throw Error("Page export has an unsupported computed import or import.meta dependency");
    return text;
  };
  const entry = join(root, "index.html");
  const entryPath = await realpath(entry);
  inside(entryPath);
  const entryBytes = await readFile(entryPath);
  const original = entryBytes.toString("utf8");
  validatePageHtml(original, true);
  pin("index.html", entryBytes);
  const parsed = parse(original, { sourceCodeLocationInfo: true });
  const htmlEl = findTag(parsed, "html");
  const headEl = findTag(htmlEl, "head");
  const bodyEl = findTag(htmlEl, "body");
  const hasShell =
    parsed.childNodes.some((node) => node.nodeName === "#documentType") ||
    Boolean(htmlEl?.sourceCodeLocation || headEl?.sourceCodeLocation || bodyEl?.sourceCodeLocation);
  const tree: HtmlParent = hasShell ? parsed : parseFragment(original);
  let needsPe = false;
  const inspect = (parent: HtmlParent): void => {
    for (const child of parent.childNodes) {
      if (!isElement(child)) continue;
      if (FORBIDDEN_TAGS.has(child.tagName))
        throw Error("Page export has an unsupported base, iframe, object or embed element");
      if (child.tagName === "script" && attr(child, "src")?.value === "/pages/pe.js")
        needsPe = true;
      inspect(child);
      if (isTemplate(child)) inspect(child.content);
    }
  };
  inspect(tree);
  const offline = `(() => {
const exported = JSON.parse(document.getElementById("pe-export").textContent);
${OFFLINE_PAGE_RUNTIME}
window.pe = offlinePage(exported);
})();`;
  let hasKit = false;
  const peScripts: HtmlElement[] = [];
  const rewriteElement = async (el: HtmlElement): Promise<HtmlChild[]> => {
    if (el.tagName === "script") {
      if (attr(el, "async") || attr(el, "defer"))
        throw Error(
          "Page export has an unsupported async or defer script; execution order must be explicit",
        );
      const src = attr(el, "src")?.value;
      if (src === "/pages/pe.js") {
        const replacement = element("script", [], offline);
        peScripts.push(replacement);
        return [replacement];
      }
      const type = attr(el, "type")?.value.trim().toLowerCase();
      if (type === "importmap") throw Error("Page export has an unsupported importmap");
      if (type && type !== "module" && !/(?:java|ecma)script/i.test(type)) return [el];
      if (src?.startsWith("/pages/kit/")) {
        if (src !== "/pages/kit/pe-kit.js") throw Error(`Unsupported kit script: ${src}`);
        hasKit = true;
        return [element("script", [], safeScript(await hostLibrary(src)))];
      }
      if (src === "/pages/revit.js")
        return [element("script", [], safeScript(await hostLibrary(src)))];
      const file = src ? await local(src, entry) : null;
      const scriptSource = file ? file.bytes.toString("utf8") : textOf(el);
      const attrs = type === "module" ? [{ name: "type", value: "module" }] : [];
      return [
        element("script", attrs, safeScript(await javascript(scriptSource, file?.path ?? entry))),
      ];
    }
    if (el.tagName === "style")
      return [element("style", [], safeStyle(await css(textOf(el), entry)))];
    if (el.tagName === "link") {
      const rel = attr(el, "rel")?.value.trim().toLowerCase();
      const href = attr(el, "href")?.value;
      if (rel === "stylesheet" && href) {
        if (href.startsWith("/pages/"))
          return [element("style", [], safeStyle(await hostLibrary(href)))];
        const file = await local(href, entry);
        return [element("style", [], safeStyle(await css(file.bytes.toString("utf8"), file.path)))];
      }
      if (rel === "icon" && href) {
        setAttr(el, "href", await data(href, entry));
        return [el];
      }
      if (DROP_LINK_RELS.has(rel ?? "")) return [];
      throw Error(`Page export has an unsupported link element: ${serializeOuter(el)}`);
    }
    if (attr(el, "srcset")?.value)
      throw Error("Page export has an unsupported srcset; use explicit local src assets");
    for (const name of ["src", "poster"]) {
      const value = attr(el, name)?.value;
      if (value) setAttr(el, name, await data(value, entry));
    }
    const style = attr(el, "style")?.value;
    if (style) setAttr(el, "style", await css(style, entry));
    await rewriteChildren(el);
    if (isTemplate(el)) await rewriteChildren(el.content);
    return [el];
  };
  const rewriteChildren = async (parent: HtmlParent): Promise<void> => {
    const next: HtmlChild[] = [];
    for (const child of parent.childNodes) {
      if (!isElement(child)) next.push(child);
      else
        for (const node of await rewriteElement(child)) {
          node.parentNode = parent;
          next.push(node);
        }
    }
    parent.childNodes = next;
  };
  await rewriteChildren(tree);
  // pe.js owns hosted kit loading; the export keeps exactly the same kit bytes inline.
  const peScript = peScripts[0];
  if (needsPe && !hasKit && peScript?.parentNode) {
    const script = await hostLibrary("/pages/kit/pe-kit.js");
    const style = await hostLibrary("/pages/kit/pe-kit.css");
    const index = peScript.parentNode.childNodes.indexOf(peScript);
    if (index >= 0)
      insertNodes(peScript.parentNode, index + 1, [
        element("style", [], safeStyle(style)),
        element("script", [], safeScript(script)),
      ]);
  }
  const provenance = {
    page: input.page,
    exportedAt: input.exportedAt,
    document: input.document,
    events: input.events,
    files: [...files.values()].sort((a, b) => a.path.localeCompare(b.path)),
  };
  insertNodes(hasShell && headEl ? headEl : tree, 0, [
    element("meta", [
      { name: "http-equiv", value: "Content-Security-Policy" },
      { name: "content", value: CSP },
    ]),
    element(
      "script",
      [
        { name: "id", value: "pe-export" },
        { name: "type", value: "application/json" },
      ],
      safeJson(provenance),
    ),
  ]);
  const html = maskKnownSecretsInText(serialize(tree));
  const sha256 = sha(html);
  const path = await writeArtifact(
    input.exports.path,
    pageExportKind.in(input.exports, sha256),
    html,
  );
  return { html, sha256, path, provenance };
}
