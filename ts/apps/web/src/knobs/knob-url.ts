import { serializeKnobs } from "@pe/web-kernel/knobs/knobs";

export const knobParam = "knobs";

export function withKnobSearch(url: URL, encoded?: string): URL {
  // Editing URLSearchParams would re-encode the route's independently authored query.
  if (url.searchParams.has(knobParam)) {
    url.search = url.search
      .slice(1)
      .split("&")
      .filter((part) => !new URLSearchParams(part).has(knobParam))
      .join("&");
  }
  if (encoded) {
    const part = new URLSearchParams([[knobParam, encoded]]).toString();
    url.search = url.search ? `${url.search}&${part}` : part;
  }
  return url;
}

export const knobReplayUrl = (url: URL) => withKnobSearch(url, serializeKnobs());
