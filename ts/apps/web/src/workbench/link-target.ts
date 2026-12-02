import { appRouteByPath, pageKeyOf, routeAddress } from "@pe/agent-contracts";
import { oneName } from "@pe/web-kernel/route/typed-route";
import { addressHref } from "#/route/address-transport";

/**
 * What a link in model-written prose may do, decided before anything is drawn. Model text is
 * untrusted, and every rule for it lives here; the renderer only draws the result.
 *
 * - `app`: a Pea chat (its id), a Page (the Page, or a pasted Place id), or an app route the
 *   generated directory lists at Main exposure (its path). Nothing else the link wrote is kept.
 *   In a chat, the address also keeps what the window carries, and a chat link opens in place: the
 *   current address with only its chat swapped, as the subagent dots do. In a notice there is no
 *   window to keep, so each is its plain address.
 * - `external`: an absolute http(s) URL on another origin, or a `mailto:` address alone.
 * - `jump`: a footnote marker or back-link the Markdown renderer itself generated.
 * - `text`: anything else. Never an anchor; copyable unless it holds a control, format or
 *   default-ignorable character, then shown as written.
 *
 * `href` is the one address: the anchor shows it, and a click, copy and new tab all open it.
 * Markdown images are never loaded: an image is its link (or text), labelled by its alt text.
 */
export type LinkTarget =
  | { kind: "app"; href: string }
  | { kind: "external"; href: string }
  | { kind: "jump"; id: string }
  | { kind: "text"; text: string; copy: boolean };

export interface LinkScope {
  /** The address the prose is drawn under. */
  frontend: string;
  /** This host's engine environment; null when unknown, so no environment-named link resolves. */
  environment: string | null;
  /** Drawn in a chat beside the window's tool (true) or in a card outside it (false). */
  inPlace: boolean;
}

// `t3-thread://v1/<thread>` or `t3-thread://v2/<environment>/<thread>`. The thread id is taken as
// written: ids hold percent escapes of their own (a delegated child's `command%3Amcp%3A…`).
const THREAD_LINK = /^t3-thread:\/\/(?:v1|v2\/([^/\s]+))\/(\S+)$/;
const PAGE_ROOT = /^\/pages\/([^/]+)(?:\/(?:index\.html)?)?$/;
const PLACE_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
// By Unicode property, never a list: controls, format characters (direction controls, zero
// widths), every default-ignorable code point (joiners, variation selectors), line separators.
const HIDDEN = /[\p{Cc}\p{Cf}\p{Default_Ignorable_Code_Point}\p{Zl}\p{Zp}]/u;
const HIDDEN_ALL = new RegExp(HIDDEN.source, "gu");

export function linkTarget(
  href: string | undefined,
  scope: LinkScope,
  /** The Markdown renderer marked this anchor as its own footnote marker or back-link. */
  footnote = false,
): LinkTarget {
  const raw = href?.trim() ?? "";
  if (footnote && /^#user-content-fn(?:ref)?-[\w-]+$/.test(raw))
    return { kind: "jump", id: raw.slice(1) };
  // One gate for every address, as written and as decoded (Markdown percent-encodes what it
  // hands over): no hidden characters, no backslash, no protocol-relative form.
  const decoded = safeDecode(raw) ?? raw;
  if (!raw || [raw, decoded].some((form) => HIDDEN.test(form) || /^\/\/|\\/.test(form)))
    return text(raw);
  const thread = THREAD_LINK.exec(raw);
  if (thread) {
    const [, environment, id] = thread;
    return environment === undefined || environment === scope.environment
      ? chat(id!, scope)
      : text(raw);
  }
  const mail = /^mailto:([^?#\s]+@[^?#\s]+)/i.exec(raw)?.[1];
  if (mail) return { kind: "external", href: `mailto:${mail}` };
  const rooted = raw.startsWith("/");
  if (!rooted && !/^https?:\/\//i.test(raw)) return text(raw);
  if (!URL.canParse(raw, scope.frontend)) return text(raw);
  const url = new URL(raw, scope.frontend);
  if (url.username || url.password) return text(raw);
  const runtime: string = import.meta.env.PE_RUNTIME_ORIGIN;
  const own = new URL(scope.frontend).origin;
  if (url.origin === own || (runtime && url.origin === new URL(runtime).origin))
    return internal(url, url.origin === own, scope) ?? text(raw);
  return rooted ? text(raw) : { kind: "external", href: url.href };
}

function internal(url: URL, own: boolean, scope: LinkScope): LinkTarget | null {
  const slug = PAGE_ROOT.exec(url.pathname)?.[1];
  const key = slug ? safeDecode(slug) : null;
  if (key && pageKeyOf(key)) {
    const page = { page: oneName(key), query: {}, fragment: "" as const };
    return app(new URL(routeAddress("page").link(page, {}), url), scope);
  }
  if (!own) return null;
  const place = url.searchParams.get("place");
  if (url.pathname === "/page" && place && PLACE_ID.test(place))
    return app(new URL(`/page?${new URLSearchParams({ place })}`, url), scope);
  const session = url.searchParams.get("thread");
  if (url.pathname === "/pea" && session) return chat(session, scope);
  const route = appRouteByPath(url.pathname);
  return route?.path === url.pathname && route.exposure === "Main" && route.directory
    ? app(new URL(route.path, url), scope)
    : null;
}

// What tool entry carries from the window it leaves (as `useDestination` does): the chat being
// read, the open Work, the fixture, and the window's frame.
const CARRIED = ["thread", "work", "fixture", "shell"] as const;

/** An app address that keeps, in a chat, what the window carries. */
function app(destination: URL, scope: LinkScope): LinkTarget {
  const query = new URLSearchParams(destination.search);
  const here = new URL(scope.frontend).searchParams;
  if (scope.inPlace) for (const key of CARRIED) if (here.has(key)) query.set(key, here.get(key)!);
  return { kind: "app", href: addressHref(destination.pathname, query) };
}

/** In a chat: this address with its chat swapped (and its turn and draft prompt dropped). */
function chat(id: string, scope: LinkScope): LinkTarget {
  if (!scope.inPlace)
    return { kind: "app", href: addressHref("/pea", new URLSearchParams({ thread: id })) };
  const here = new URL(scope.frontend);
  const query = new URLSearchParams(here.search);
  query.set("thread", id);
  query.delete("turn");
  query.delete("prompt");
  return { kind: "app", href: addressHref(here.pathname, query) };
}

// A label that reads as an address: a scheme URL, `www.`, `mailto:`, an email address, or a bare
// domain or IPv4 host.
const ADDRESS_LABEL =
  /^(?:[a-z][a-z\d+.-]*:\/\/\S+|www\.\S+|mailto:\S+|[^\s@/]+@\S+|(?:(?:[a-z\d](?:[a-z\d-]*[a-z\d])?\.)+[a-z]{2,}|(?:\d{1,3}\.){3}\d{1,3})(?::\d+)?(?:[/?#]\S*)?)$/i;

/**
 * A link's words must not name another address than the one it opens. When the label reads as an
 * address and is not this link's own, answers what to show instead: the address the link opens.
 * Null when the label may stand (prose, or the link's own address however it is spelled).
 */
export function misleadingLabel(label: string, href: string, frontend: string): string | null {
  const words = label.trim();
  if (!ADDRESS_LABEL.test(words)) return null;
  const opens = new URL(href, frontend);
  if (opens.protocol === "mailto:")
    return words.toLowerCase().replace(/^mailto:/, "") === opens.pathname.toLowerCase()
      ? null
      : href;
  const bare = !/^[a-z][a-z\d+.-]*:/i.test(words);
  const said = URL.canParse(bare ? `https://${words}` : words)
    ? new URL(bare ? `https://${words}` : words)
    : null;
  const path = (url: URL) => url.pathname.replace(/\/$/, "");
  const same =
    said !== null &&
    said.host === opens.host &&
    (bare || said.protocol === opens.protocol) &&
    path(said) === path(opens) &&
    said.search === opens.search &&
    said.hash === opens.hash;
  return same ? null : href;
}

/** Text a person can copy, unless it hides characters: then it shows as written, uncopyable. */
function text(raw: string): LinkTarget {
  const path = /^(?:file:\/\/)?\/?([A-Za-z]:[\\/].*)$/i.exec(raw)?.[1];
  const shown = path ? (safeDecode(path) ?? path) : raw;
  if (!HIDDEN.test(shown)) return { kind: "text", text: shown, copy: true };
  return { kind: "text", text: raw.replace(HIDDEN_ALL, escape), copy: false };
}
const escape = (char: string) =>
  `\\u{${char.codePointAt(0)!.toString(16).toUpperCase().padStart(4, "0")}}`;

function safeDecode(value: string) {
  try {
    return decodeURIComponent(value);
  } catch {
    return null;
  }
}
