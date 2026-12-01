import { peClient } from "#/host/pe-client";

export async function pageOpenHref(slug: string, target: string | null, ticket: string) {
  const { href } = await peClient.call("page.open", { body: { slug, target, ticket } });
  const destination = new URL(href, window.location.href);
  if (destination.origin !== window.location.origin) throw Error("Invalid Page destination");
  return destination.href;
}

export function navigatePage(href: string) {
  window.location.assign(href);
}
