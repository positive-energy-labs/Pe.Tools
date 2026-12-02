import { Link as RouterLink, useRouter } from "@tanstack/react-router";
import type { ComponentProps } from "react";
import { browserAddress, pressAddress, type AddressOptions } from "./address-transport";

/** Keep router hrefs and preloading. A same-window click supplies its visit before routing. */
export const Link = ((props: ComponentProps<typeof RouterLink>) => {
  const router = useRouter();
  return (
    <RouterLink
      {...props}
      onClick={(event) => {
        props.onClick?.(event);
        const target = event.currentTarget.getAttribute("target");
        if (
          event.defaultPrevented ||
          props.disabled ||
          event.button !== 0 ||
          event.metaKey ||
          event.ctrlKey ||
          event.altKey ||
          event.shiftKey ||
          (target && target !== "_self") ||
          event.currentTarget.hasAttribute("download") ||
          event.currentTarget.origin !== browserAddress().origin
        )
          return;
        event.preventDefault();
        void pressAddress(router, props as AddressOptions);
      }}
    />
  );
}) as typeof RouterLink;
