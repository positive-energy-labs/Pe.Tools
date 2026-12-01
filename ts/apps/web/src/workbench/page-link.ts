import { pageFileTarget, pageKeyOf, routeAddress } from "@pe/agent-contracts";
import { oneName } from "@pe/web-kernel/route/typed-route";

/** A Page on this runtime opens as a Page Place (ADR 0062), on the document its link names.
 * Foreign hosts and Page assets remain ordinary links. This changes navigation only. */
export function pageLink(href: string, frontend: string) {
  try {
    const url = new URL(href, frontend);
    const own = new URL(frontend).origin;
    const host: string = import.meta.env.PE_RUNTIME_ORIGIN;
    if (
      !["http:", "https:"].includes(url.protocol) ||
      url.username ||
      url.password ||
      (url.origin !== own && (!host || url.origin !== new URL(host).origin))
    )
      return null;
    const match = /^\/pages\/([^/]+)(?:\/(?:@[^/]+\/)?(?:index\.html)?)?$/.exec(url.pathname);
    if (!match) return null;
    const slug = decodeURIComponent(match[1]!);
    if (!pageKeyOf(slug)) return null;
    const target = pageFileTarget(url.pathname);
    if (target === undefined) return null;
    const { target: _target, ...query } = Object.fromEntries(url.searchParams);
    const page = { page: oneName(slug), query, fragment: url.hash.slice(1) };
    const carry = target ? { target } : {};
    return { slug, page, carry, href: routeAddress("page").link(page, carry) };
  } catch (error) {
    console.warn("ts/apps/web/src/workbench/page-link.ts: fallback after failure", error);
    return null;
  }
}
