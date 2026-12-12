import {
  ComboboxClear as SdkClear,
  ComboboxContent as SdkContent,
  ComboboxEmpty as SdkEmpty,
  ComboboxGroupLabel as SdkGroupLabel,
  ComboboxItem as SdkItem,
  ComboboxList as SdkList,
  ComboboxTrigger as SdkTrigger,
} from "@ui-sdk/react/combobox";
import type { ReactNode } from "react";
import { faced } from "./face.ts";

/**
 * Search-and-select over grouped options. Typing filters, arrows move the highlight, Enter or a
 * press selects. The list is a manual popover the combobox opens itself, so a press on the input
 * or the trigger keeps it open (no light-dismiss race with the press that opened it). Controlled
 * through `value` + `onValueChange`.
 */
export { Combobox, ComboboxGroup, ComboboxInput } from "@ui-sdk/react/combobox";

/** The framed field holding the input and its clear and trigger buttons; the list anchors to it. */
export function ComboboxField(p: { children: ReactNode; className?: string }) {
  return <div className={p.className ? `pe-combo ${p.className}` : "pe-combo"}>{p.children}</div>;
}

export const ComboboxClear = faced(SdkClear, "pe-combo-button");
export const ComboboxTrigger = faced(SdkTrigger, "pe-combo-button");
export const ComboboxContent = faced(SdkContent, "pe-float pe-float-list", "layer");
export const ComboboxList = faced(SdkList, "pe-options");
export const ComboboxEmpty = faced(SdkEmpty, "pe-options-empty");
export const ComboboxGroupLabel = faced(SdkGroupLabel, "pe-group-label");
export const ComboboxItem = faced(SdkItem, "pe-option");
