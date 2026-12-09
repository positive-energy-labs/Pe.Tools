/**
 * The review verbs (accept, deny, unstage) in one colour language wherever they draw. Without
 * children the verb is its icon and its kind is its name. The person's commit is a Button, never these.
 */
import type { ComponentProps } from "react";
import { Check, Undo2, X } from "lucide-react";

import "@pe/kit/lang/lang.css";
import { cn } from "@pe/kit/lib/utils";

export type VerdictKind = "take" | "unsuggest" | "clear" | "undo";

const ICON = { take: Check, unsuggest: X, clear: Undo2, undo: Undo2 } as const;

export function Verdict({
  kind,
  children,
  type,
  ...props
}: { kind: VerdictKind } & Omit<ComponentProps<"button">, "className" | "title">) {
  const Icon = ICON[kind];
  return (
    <button
      type={type ?? "button"}
      data-slot="verdict"
      data-kind={kind}
      data-tone={kind === "take" ? "pea" : kind === "clear" ? "caution" : undefined}
      className={cn(
        "inline-flex h-(--item-h) cursor-pointer items-center justify-center gap-[3px] whitespace-nowrap border-0 bg-transparent px-1.5 t-small font-medium disabled:cursor-progress disabled:text-ink-2 [&>svg]:size-3 [&>svg]:shrink-0",
        kind !== "take" && kind !== "clear" && "text-ink",
      )}
      aria-label={children == null ? kind : undefined}
      {...props}
    >
      <Icon />
      {children}
    </button>
  );
}
