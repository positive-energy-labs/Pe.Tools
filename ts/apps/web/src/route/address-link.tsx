import { createLink, useRouter } from "@tanstack/react-router";
import type { ComponentPropsWithRef } from "react";
import { browserAddress, captureVisit, historyOf, requestAddress } from "./url";

/** Keep router hrefs and preloading, and give same-window navigation its own visit. */
function VisitAnchor({ onClick, ...props }: ComponentPropsWithRef<"a">) {
  const history = historyOf(useRouter());
  return (
    <a
      {...props}
      onClick={(event) => {
        const link = event.currentTarget;
        const target = link.getAttribute("target");
        if (
          event.defaultPrevented ||
          props["aria-disabled"] ||
          event.button !== 0 ||
          event.metaKey ||
          event.ctrlKey ||
          event.altKey ||
          event.shiftKey ||
          (target && target !== "_self") ||
          link.hasAttribute("download") ||
          link.origin !== browserAddress().origin
        ) {
          onClick?.(event);
          return;
        }
        requestAddress(history, captureVisit(history), () => onClick?.(event));
      }}
    />
  );
}

export const Link = createLink(VisitAnchor);
