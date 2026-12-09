/** The one head band (B14, B17): a pane head, a folded lip and a section head are this one row.
 *  Its children shrink with the head, and the last one truncates (a long figure head). */
import type { ElementType, HTMLAttributes, ReactNode } from "react";
import { useHint } from "../overlay/index.tsx";

type RailProps = HTMLAttributes<HTMLElement> & { as?: ElementType; help?: string; head: ReactNode };

const ASIDE = "ml-auto flex min-w-0 items-center gap-1 *:last:truncate";
export const Rail = ({ as: As = "div", help, head, children, className, ...rest }: RailProps) => (
  <As className={`flex min-w-0 items-center gap-2 ${className}`} {...rest}>
    <span className="min-w-0 truncate font-strong" {...(help && useHint(help))}>
      {head}
    </span>
    {children && <span className={ASIDE}>{children}</span>}
  </As>
);
