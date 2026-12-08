import { Switch as SwitchPrimitive } from "@base-ui/react/switch";

import { tv, type VariantProps } from "../../lib/tv";
import { TooltipHint } from "./tooltip";

export const switchRecipe = tv({
  slots: {
    root: "peer group/switch relative inline-flex shrink-0 items-center rounded-full border border-transparent transition-all after:absolute after:-inset-x-3 after:-inset-y-2 aria-invalid:border-caution aria-invalid:ring-2 aria-invalid:ring-caution data-checked:bg-ink data-unchecked:bg-line dark:data-unchecked:bg-line/80 data-disabled:cursor-not-allowed data-disabled:opacity-50",
    thumb:
      "pointer-events-none block rounded-full ring-0 transition-transform dark:data-unchecked:bg-ink",
  },
  variants: {
    size: {
      sm: {
        root: "h-[14px] w-[24px]",
        thumb: "size-3 data-checked:translate-x-[calc(100%-2px)] data-unchecked:translate-x-0",
      },
      default: {
        root: "h-[16.6px] w-[28px]",
        thumb: "size-3.5 data-checked:translate-x-[calc(100%-2px)] data-unchecked:translate-x-0",
      },
    },
  },
  defaultVariants: { size: "default" },
});

function Switch({
  size = "default",
  ...props
}: Omit<SwitchPrimitive.Root.Props, "className"> & VariantProps<typeof switchRecipe>) {
  const { root, thumb } = switchRecipe({ size });
  return (
    <SwitchPrimitive.Root data-slot="switch" data-size={size} className={root()} {...props}>
      <SwitchPrimitive.Thumb data-slot="switch-thumb" data-surface="page" className={thumb()} />
    </SwitchPrimitive.Root>
  );
}

/**
 * A switch with its refusal beside it: a refused switch is disabled and says why on the surface,
 * not in a title.
 */
export function SwitchRow({
  label,
  checked,
  onCheckedChange,
  refusal,
  disabled = false,
  says,
}: {
  label: string;
  checked: boolean;
  onCheckedChange: (checked: boolean) => void;
  /** Present, the switch cannot move; this sentence says why. */
  refusal?: string | null;
  /** The switch cannot move, and nothing was refused; the caller says why in its own words. */
  disabled?: boolean;
  /** What turning it on does. */
  says: string;
}) {
  return (
    <span className="flex min-w-0 flex-col gap-0.5">
      <TooltipHint content={says}>
        <label className="flex items-center gap-2">
          <span className="min-w-0 flex-1">{label}</span>
          <Switch
            size="sm"
            checked={checked}
            disabled={disabled || Boolean(refusal)}
            onCheckedChange={onCheckedChange}
          />
        </label>
      </TooltipHint>
      {refusal ? <span data-tone="caution">{refusal}</span> : null}
    </span>
  );
}

export { Switch };
