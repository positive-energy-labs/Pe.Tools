import {
  PopoverContent as SdkContent,
  PopoverDescription as SdkDescription,
  PopoverTitle as SdkTitle,
} from "@ui-sdk/react/popover";
import { faced } from "./face.ts";

export { Popover, PopoverClose, PopoverTrigger } from "@ui-sdk/react/popover";

export const PopoverContent = faced(SdkContent, "pe-float pe-float-panel", "layer");
export const PopoverTitle = faced(SdkTitle, "pe-float-title");
export const PopoverDescription = faced(SdkDescription, "pe-float-desc");
