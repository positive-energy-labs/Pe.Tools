import { PopoverContent, type PopoverContentProps } from "./popover-internal";
export {
  activeOverlay,
  Popover,
  PopoverTrigger,
  PopoverContent,
  PopoverClose,
  PopoverTitle,
  PopoverDescription,
  PopoverBoundary,
  SubjectBox,
  usePopoverSide,
  sideAwayFrom,
  type PopoverContentProps,
} from "./popover-internal";

/** Subject overlays inherit placement; a route cannot pin them over their subject. */
export type SubjectPopoverContentProps = Omit<PopoverContentProps, "side" | "align">;
export function SubjectPopoverContent(props: SubjectPopoverContentProps) {
  return <PopoverContent {...props} />;
}
