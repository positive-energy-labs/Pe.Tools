import { appRouteByPath, pageKeyOf, routeAddress } from "@pe/agent-contracts";
import { SessionRef } from "@pe/agent-contracts/pea-session";
import { oneName } from "@pe/web-kernel/route/typed-route";

/**
 * What a link or image in model-written prose may do, decided before anything is drawn. Every
 * rule for Pea's prose lives here; the renderer only draws the result. Model text is untrusted:
 *
 * - A chat link carries the chat id and nothing else. An engine `t3-thread://v2` link resolves
 *   only when it names this host's engine environment.
 * - A Page link carries the Page and nothing else: no query, fragment or document.
 * - An app route carries its path only, and only a route the generated directory lists at Main
 *   exposure. No route declares a field safe for links yet; a link drops query and fragment.
 * - An external site is an absolute http(s) URL on another origin, without credentials.
 * - Everything else is `text`: never an anchor, so a click cannot leave the app on a dead page.
 *   It is copyable unless it holds control, invisible or bidirectional-control characters.
 *
 * `href` is the one final URL: the anchor shows it and the plain-click handler opens it.
 */
export type LinkTarget =
  | { kind: "chat"; session: SessionRef; href: string }
  | { kind: "page"; page: PageValue; href: string }
  | { kind: "route"; href: string }
  | { kind: "external"; href: string }
  | { kind: "text"; text: string; copy: boolean };

/** An image loads by itself only as a same-origin Page asset; any other is drawn as its link. */
export type ImageTarget = { kind: "asset"; src: string } | LinkTarget;

/** Where the prose is drawn: the frontend URL and this host's engine environment (null: unknown,
 * so no environment-named thread link resolves). */
export interface LinkScope {
  frontend: string;
  environment: string | null;
}

type PageValue = { page: ReturnType<typeof oneName>; query: Record<string, string>; fragment: "" };

// `t3-thread://v1/<thread>` or `t3-thread://v2/<environment>/<thread>`. The thread id is taken as
// written: ids hold percent escapes of their own (a delegated child's `command%3Amcp%3A…`).
const THREAD_LINK = /^t3-thread:\/\/(?:v1|v2\/([^/\s]+))\/(\S+)$/;
const PAGE_ROOT = /^\/pages\/([^/]+)(?:\/(?:index\.html)?)?$/;
// Control, format (bidi overrides, zero-width, BOM, soft hyphen) and line/paragraph separators.
const HIDDEN = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u;

export function linkTarget(href: string | undefined, scope: LinkScope): LinkTarget {
  const raw = href?.trim() ?? "";
  const thread = THREAD_LINK.exec(raw);
  if (thread) {
    const [, environment, id] = thread;
    return environment === undefined || environment === scope.environment ? chat(id!) : text(raw);
  }
  const internal = internalUrl(raw, scope.frontend);
  if (internal) {
    const slug = PAGE_ROOT.exec(internal.pathname)?.[1];
    const key = slug ? safeDecode(slug) : null;
    if (key && pageKeyOf(key)) {
      const page: PageValue = { page: oneName(key), query: {}, fragment: "" };
      return { kind: "page", page, href: routeAddress("page").link(page, {}) };
    }
    if (internal.origin === new URL(scope.frontend).origin) {
      const session = internal.searchParams.get("thread");
      if (internal.pathname === "/pea" && session) return chat(session);
      const route = appRouteByPath(internal.pathname);
      if (route?.path === internal.pathname && route.exposure === "Main" && route.directory)
        return { kind: "route", href: route.path };
    }
    return text(raw);
  }
  if (/^https?:\/\//i.test(raw) && URL.canParse(raw)) {
    const url = new URL(raw);
    if (url.origin !== new URL(scope.frontend).origin && !url.username && !url.password)
      return { kind: "external", href: url.href };
  }
  return text(raw);
}

export function imageTarget(src: string | undefined, scope: LinkScope): ImageTarget {
  const internal = internalUrl(src?.trim() ?? "", scope.frontend);
  return internal?.pathname.startsWith("/pages/")
    ? { kind: "asset", src: internal.href }
    : linkTarget(src, scope);
}

function chat(id: string): LinkTarget {
  const session = SessionRef.make(id);
  return { kind: "chat", session, href: `/pea?${new URLSearchParams({ thread: session })}` };
}

/**
 * A link into this app or its runtime host: a root path, or an absolute http(s) URL on either
 * origin. Protocol-relative (`//…`) and backslash forms are refused rather than normalized.
 */
function internalUrl(raw: string, frontend: string) {
  if (raw.includes("\\") || HIDDEN.test(raw)) return null;
  const rooted = raw.startsWith("/") && !raw.startsWith("//");
  if (!rooted && !/^https?:\/\//i.test(raw)) return null;
  if (!URL.canParse(raw, frontend)) return null;
  const url = new URL(raw, frontend);
  const runtime: string = import.meta.env.PE_RUNTIME_ORIGIN;
  const own = [new URL(frontend).origin, ...(runtime ? [new URL(runtime).origin] : [])];
  return own.includes(url.origin) && !url.username && !url.password ? url : null;
}

/** Text a person can copy, unless it hides characters: then it shows as written, uncopyable. */
function text(raw: string): LinkTarget {
  const path = /^(?:file:\/\/)?\/?([A-Za-z]:[\\/].*)$/i.exec(raw)?.[1];
  const shown = path ? (safeDecode(path) ?? path) : raw;
  if (!HIDDEN.test(shown)) return { kind: "text", text: shown, copy: true };
  return { kind: "text", text: raw.replace(HIDDEN_ALL, escape), copy: false };
}
const HIDDEN_ALL = new RegExp(HIDDEN.source, "gu");
const escape = (char: string) =>
  `\\u{${char.codePointAt(0)!.toString(16).toUpperCase().padStart(4, "0")}}`;

function safeDecode(value: string) {
  try {
    return decodeURIComponent(value);
  } catch {
    return null;
  }
}
