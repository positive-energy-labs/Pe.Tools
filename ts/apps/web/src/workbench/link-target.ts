import { SessionRef } from "@pe/agent-contracts/pea-session";
import { admittedDestination } from "#/navigation/model";
import { pageLink } from "./page-link";

/**
 * What a link in Pea's prose names, decided before any anchor is drawn. Every kind but `text`
 * carries an `href` this app can stand behind; `text` (a file path, an unknown scheme, a dead
 * same-origin path, a malformed link) is never an anchor, so a click cannot leave the app on a
 * dead page. `href` is what copy and middle click see; a plain click goes through `kind`'s owner.
 */
export type LinkTarget =
  | { kind: "chat"; session: SessionRef; href: string }
  | ({ kind: "page" } & NonNullable<ReturnType<typeof pageLink>>)
  | { kind: "route"; href: string }
  | { kind: "external"; href: string }
  | { kind: "text"; text: string };

// The engine's thread link: `t3-thread://v1/<thread>` or `t3-thread://v2/<environment>/<thread>`.
// The thread id is taken as written: ids hold percent escapes of their own (a delegated child's
// `command%3Amcp%3A…`), so decoding would name another thread.
const THREAD_LINK = /^t3-thread:\/\/(?:v1|v2\/[^/\s]+)\/(\S+)$/;

/** Classify `href` as written in the message, against the frontend URL it is drawn under. */
export function linkTarget(href: string | undefined, frontend: string): LinkTarget {
  const raw = href?.trim() ?? "";
  const thread = THREAD_LINK.exec(raw)?.[1];
  // ponytail: a v2 link's environment is not checked. Pe runs one engine environment, so every
  // thread link names it; an unknown thread lands on the chat's own missing-chat recovery.
  if (thread) {
    const session = SessionRef.make(thread);
    return { kind: "chat", session, href: `/pea?${new URLSearchParams({ thread: session })}` };
  }
  const page = raw ? pageLink(raw, frontend) : null;
  if (page) return { kind: "page", ...page };
  const route = raw ? admittedDestination(raw, frontend) : null;
  if (route) return { kind: "route", href: route };
  // An absolute http(s) URL to another origin. A same-origin path that is not an app route
  // (`/C:/Users/…`) falls through to text: the host would answer it with a bare 404.
  if (/^https?:\/\//i.test(raw) && URL.canParse(raw)) {
    const url = new URL(raw);
    if (url.origin !== new URL(frontend).origin && !url.username && !url.password)
      return { kind: "external", href: url.href };
  }
  return { kind: "text", text: filePath(raw) ?? raw };
}

/** `/C:/Users/a%20b/x.json` as markdown hands it over, back to the path a person can paste. */
function filePath(raw: string) {
  const path = /^(?:file:\/\/)?\/?([A-Za-z]:[\\/].*)$/i.exec(raw)?.[1];
  if (!path) return null;
  try {
    return decodeURI(path);
  } catch {
    return path;
  }
}
