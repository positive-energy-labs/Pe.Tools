import {
  DialogBackdrop,
  DialogContent as SdkDialogContent,
  DialogDescription as SdkDialogDescription,
  DialogTitle as SdkDialogTitle,
} from "@ui-sdk/react/dialog";
import {
  DrawerBackdrop,
  DrawerContent as SdkDrawerContent,
  DrawerDescription as SdkDrawerDescription,
  DrawerTitle as SdkDrawerTitle,
} from "@ui-sdk/react/drawer";
import type { ComponentProps } from "react";
import { faced } from "./face.ts";

/**
 * Modal dialog and drawer. Both open in place in the top layer behind a blurred scrim; the page
 * goes inert and focus is trapped while they are open. Each content part draws its own backdrop,
 * so a caller cannot forget it. The dialog scales up from depth; the drawer slides from its
 * `side` (the SDK drives the slide and the scrim's opacity, so a drag can interrupt it).
 */
export { Dialog, DialogClose, DialogTrigger } from "@ui-sdk/react/dialog";
export { Drawer, DrawerClose, DrawerTrigger } from "@ui-sdk/react/drawer";

const DialogPanel = faced(SdkDialogContent, "pe-dialog", "layer");
const DrawerPanel = faced(SdkDrawerContent, "pe-drawer", "layer");

export function DialogContent(props: ComponentProps<typeof SdkDialogContent>) {
  return (
    <>
      <DialogBackdrop className="pe-backdrop" />
      <DialogPanel {...props} />
    </>
  );
}

export function DrawerContent(props: ComponentProps<typeof SdkDrawerContent>) {
  return (
    <>
      <DrawerBackdrop className="pe-backdrop" />
      <DrawerPanel {...props} />
    </>
  );
}

export const DialogTitle = faced(SdkDialogTitle, "pe-float-title");
export const DialogDescription = faced(SdkDialogDescription, "pe-float-desc");
export const DrawerTitle = faced(SdkDrawerTitle, "pe-float-title");
export const DrawerDescription = faced(SdkDrawerDescription, "pe-float-desc");
