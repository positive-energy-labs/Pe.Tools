import {
  PopoverContent as SdkContent,
  PopoverDescription as SdkDescription,
  PopoverTitle as SdkTitle,
} from "@ui-sdk/react/popover";
import { faced } from "./face.ts";

/**
 * Anchored popover. The content opens in place in the top layer (`showPopover()`, no portal), so
 * it stays a DOM descendant of whatever renders it. A press outside or Escape closes it, and
 * nested popovers close innermost first. Drive it with `open` + `onOpenChange`; cancel a
 * particular close with `details.cancel()` (an armed command that survives Escape).
 */
export { Popover, PopoverClose, PopoverTrigger } from "@ui-sdk/react/popover";

/** The floating panel. Placement props (`side`, `align`, `sideOffset`) pass through. */
export const PopoverContent = faced(SdkContent, "pe-float pe-float-panel", "layer");
export const PopoverTitle = faced(SdkTitle, "pe-float-title");
export const PopoverDescription = faced(SdkDescription, "pe-float-desc");
