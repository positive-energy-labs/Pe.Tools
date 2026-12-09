/** The one head band (B14, B17): a pane head, a folded lip and a section head are this one row. */
import type { ElementType, HTMLAttributes, ReactNode } from "react";
import { useHint } from "../overlay/index.tsx";

type RailProps = HTMLAttributes<HTMLElement> & { as?: ElementType; help?: string; head: ReactNode };

export const Rail = ({ as: As = "div", help, head, children, className, ...rest }: RailProps) => (
  <As className={`flex min-w-0 items-center gap-2 ${className}`} {...rest}>
    <span className="min-w-0 truncate font-strong" {...(help && useHint(help))}>
      {head}
    </span>
    {children && <span className="ml-auto flex flex-none items-center gap-1">{children}</span>}
  </As>
);
