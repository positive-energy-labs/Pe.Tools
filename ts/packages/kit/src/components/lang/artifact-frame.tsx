import type { ReactNode } from "react";
import { cn } from "../../lib/utils";
import { Rail } from "./rail";

import "./lang.css";

interface ArtifactFrameProps {
  head?: ReactNode;
  headTrail?: ReactNode;
  headFit?: "line" | "wrap";
  foot?: ReactNode;
  children: ReactNode;
  className?: string;
  label?: string;
  "data-key"?: string;
}

export function ArtifactFrame({
  head,
  headTrail,
  headFit,
  foot,
  children,
  className,
  label,
  "data-key": key,
}: ArtifactFrameProps) {
  return (
    <div
      data-surface="artifact"
      data-slot="artifact-frame"
      data-key={key}
      className={cn("flex min-h-0 min-w-0 flex-1 flex-col", className)}
      role={label ? "group" : undefined}
      aria-label={label}
    >
      {head != null ? (
        <Rail ground="recess" lead={head} trail={headTrail} fit={headFit} size="control" />
      ) : null}
      {children}
      {foot != null ? <Rail ground="recess" lead={foot} edge="top" size="control" /> : null}
    </div>
  );
}
