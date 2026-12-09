import * as React from "react";
import { Input as InputPrimitive } from "@base-ui/react/input";

import { tv, type VariantProps } from "../../lib/tv";

export const inputRecipe = tv({
  base: "w-full min-w-0 px-(--control-pad-x) py-0.5 t-small file:inline-flex file:h-6 file:border-0 file:bg-transparent file:font-semibold file:text-ink placeholder:text-ink-2 disabled:pointer-events-none disabled:cursor-not-allowed disabled:opacity-50",
  variants: {
    kind: {
      field: "",
      check: "size-4 w-auto shrink-0 p-0 accent-ink",
    },
    surface: {
      field:
        "min-h-(--control-h) rounded-control border border-line bg-line/20 transition-colors aria-invalid:border-caution disabled:bg-transparent",
      embedded: "flex-1 bg-transparent disabled:opacity-100",
    },
    face: {
      mono: "face-mono",
    },
  },
  compoundVariants: [
    { kind: "check", surface: "field", class: "min-h-0 rounded-none border-0 bg-transparent" },
  ],
  defaultVariants: { kind: "field", surface: "field" },
});

export function Input({
  type,
  surface,
  face,
  ...props
}: Omit<React.ComponentProps<"input">, "className" | "title"> & VariantProps<typeof inputRecipe>) {
  const isField = type !== "checkbox" && surface !== "embedded";
  return (
    <InputPrimitive
      type={type}
      data-slot="input"
      data-control-frame={isField ? "" : undefined}
      className={inputRecipe({ kind: type === "checkbox" ? "check" : "field", surface, face })}
      {...props}
    />
  );
}

export function Label(props: Omit<React.ComponentProps<"label">, "className">) {
  return (
    <label
      data-slot="label"
      className="flex items-center gap-2 t-small font-semibold select-none peer-disabled:cursor-not-allowed peer-disabled:opacity-50"
      {...props}
    />
  );
}

const textareaRecipe = tv({
  base: "flex field-sizing-content w-full resize-none rounded-control border border-line bg-line/20 px-(--control-pad-x) py-2 transition-colors placeholder:text-ink-2 disabled:cursor-not-allowed disabled:opacity-50 aria-invalid:border-caution aria-invalid:ring-2 aria-invalid:ring-caution dark:bg-line/30",
  variants: {
    size: { compact: "min-h-9", normal: "min-h-16", tall: "min-h-32" },
    surface: {
      field: "t-small",
      embedded: "t-prose rounded-none border-0 bg-transparent dark:bg-transparent",
    },
    face: { mono: "face-mono" },
  },
  defaultVariants: { size: "normal", surface: "field" },
});

export function Textarea({
  size,
  surface,
  face,
  ...props
}: Omit<React.ComponentProps<"textarea">, "className"> & VariantProps<typeof textareaRecipe>) {
  return (
    <textarea
      data-slot="textarea"
      data-control-frame={surface !== "embedded" ? "" : undefined}
      className={textareaRecipe({ size, surface, face })}
      {...props}
    />
  );
}
