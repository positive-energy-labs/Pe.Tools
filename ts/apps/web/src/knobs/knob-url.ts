import { replayKnobs, serializeKnobs } from "@pe/web-kernel/knobs/knobs";
import { systemAddressWrite } from "#/route/address-transport";

const knobParam = "knobs";

function withKnobSearch(url: URL, encoded?: string): URL {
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

export function restoreKnobsFromUrl() {
  const url = new URL(window.location.href);
  const encoded = url.searchParams.get(knobParam);
  replayKnobs(encoded);
  if (encoded !== null)
    systemAddressWrite(() =>
      window.history.replaceState(window.history.state, "", withKnobSearch(url)),
    );
}
