import { useCallback, useRef } from "react";
import { HOVER_GRACE } from "./hover-grace";
import {
  Popover,
  PopoverContent,
  PopoverTrigger,
  type OverlayChangeDetails,
  type PopoverContentProps,
  type PopoverProps,
  type PopoverTriggerProps,
} from "./popover";

export function HoverCard({ onOpenChange, ...props }: PopoverProps) {
  const pinned = useRef(false);
  const hoverOpened = useRef(false);
  const handleOpenChange = useCallback(
    (next: boolean, details: OverlayChangeDetails) => {
      if (next) {
        hoverOpened.current = details.reason === "trigger-hover";
        if (details.reason === "trigger-press") pinned.current = true;
      } else if (details.reason === "trigger-press" && hoverOpened.current && !pinned.current) {
        pinned.current = true;
        hoverOpened.current = false;
        return details.cancel();
      } else if (details.reason === "trigger-hover" && pinned.current) {
        return details.cancel();
      } else {
        pinned.current = false;
        hoverOpened.current = false;
      }
      onOpenChange?.(next, details);
    },
    [onOpenChange],
  );
  return <Popover {...props} onOpenChange={handleOpenChange} />;
}

export const HoverCardTrigger = ({
  openOnHover = true,
  delay = 500,
  closeDelay = HOVER_GRACE,
  ...props
}: PopoverTriggerProps) => (
  <PopoverTrigger openOnHover={openOnHover} delay={delay} closeDelay={closeDelay} {...props} />
);

export const HoverCardContent = ({
  initialFocus = (t) => t === "keyboard",
  ...props
}: PopoverContentProps) => (
  <PopoverContent data-slot="hover-card-content" initialFocus={initialFocus} {...props} />
);
