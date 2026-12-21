import {
  MenuContent as SdkContent,
  MenuGroupLabel as SdkGroupLabel,
  MenuItem as SdkItem,
  MenuSeparator as SdkSeparator,
  MenuSubContent as SdkSubContent,
  MenuSubTrigger as SdkSubTrigger,
} from "@ui-sdk/react/menu";
import { faced } from "./face.ts";

export { Menu, MenuGroup, MenuSub, MenuTrigger } from "@ui-sdk/react/menu";

export const MenuContent = faced(SdkContent, "pe-float pe-menu", "layer");
export const MenuSubContent = faced(SdkSubContent, "pe-float pe-menu", "layer");
export const MenuItem = faced(SdkItem, "pe-option");
export const MenuSubTrigger = faced(SdkSubTrigger, "pe-option pe-option-sub");
export const MenuGroupLabel = faced(SdkGroupLabel, "pe-group-label");
export const MenuSeparator = faced(SdkSeparator, "pe-menu-separator");
