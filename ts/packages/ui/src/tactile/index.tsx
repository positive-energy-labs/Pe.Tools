import type { DismissReason } from "@ui-sdk/core";
import type { PopoverProps } from "@ui-sdk/react/popover";

/**
 * Placeholder surface contract for `@pe/ui/tactile`.
 * Wave 3b (`w3b-ui-sdk-tactile-controls`) replaces this stub with the tactile control wrappers.
 */
export interface TactileSurfaceContract {
  readonly family: "tactile";
  readonly popoverProps?: PopoverProps;
  readonly dismissReason?: DismissReason;
}

export const TACTILE_SURFACE: TactileSurfaceContract = {
  family: "tactile",
};
