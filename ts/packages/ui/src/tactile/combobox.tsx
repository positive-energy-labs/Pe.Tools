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

export { Combobox, ComboboxGroup, ComboboxInput } from "@ui-sdk/react/combobox";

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
