import { Switch as SwitchPrimitive } from "@base-ui/react/switch";

import { cn } from "../../lib/utils";
import { TooltipHint } from "./tooltip";

export function Switch({
  size = "default",
  ...props
}: Omit<SwitchPrimitive.Root.Props, "className"> & { size?: "sm" | "default" }) {
  return (
    <SwitchPrimitive.Root
      data-slot="switch"
      data-size={size}
      className={cn(
        "peer group/switch relative inline-flex shrink-0 items-center rounded-full border border-transparent transition-all after:absolute after:-inset-x-3 after:-inset-y-2 aria-invalid:border-caution aria-invalid:ring-2 aria-invalid:ring-caution data-checked:bg-ink data-unchecked:bg-line dark:data-unchecked:bg-line/80 data-disabled:cursor-not-allowed data-disabled:opacity-50",
        size === "sm" ? "h-[14px] w-[24px]" : "h-[16.6px] w-[28px]",
      )}
      {...props}
    >
      <SwitchPrimitive.Thumb
        data-slot="switch-thumb"
        data-surface="page"
        className={cn(
          "pointer-events-none block rounded-full ring-0 transition-transform data-checked:translate-x-[calc(100%-2px)] data-unchecked:translate-x-0 dark:data-unchecked:bg-ink",
          size === "sm" ? "size-3" : "size-3.5",
        )}
      />
    </SwitchPrimitive.Root>
  );
}

/** A switch with its refusal beside it: a refused switch is disabled and says why on the surface. */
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
  refusal?: string | null;
  disabled?: boolean;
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
