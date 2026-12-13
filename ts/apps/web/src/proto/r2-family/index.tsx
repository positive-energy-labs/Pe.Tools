/**
 * Round 2 Synthesis Plane 2: Structure (`/proto-r2-family` — "Causal CAD Bench + Proof Sheet").
 * Clean single-instance full-stage mount below the shell's top rail so R4Frame never double-mounts
 * the unregistered prototype route.
 */
import { useLayoutEffect, useState } from "react";
import { createPortal } from "react-dom";
import { Surface } from "@pe/ui/pane";
import { BenchMode } from "./bench-mode";
import { MatrixMode } from "./matrix-mode";
import { ProofSheetMode } from "./proof-sheet-mode";
import "./r2-family.css";
import { StudioProvider, useStudio } from "./store";
import { StudioHeader } from "./studio-header";

let activeMountOwner: symbol | null = null;

export function FamilyFoundryStudio() {
  const [me] = useState(() => Symbol("proto-r2-family"));
  const [top, setTop] = useState<number | null>(null);

  useLayoutEffect(() => {
    if (activeMountOwner) return;
    activeMountOwner = me;
    const deskTop = document.querySelector("[data-r4-desk]")?.getBoundingClientRect().top ?? 0;
    setTop(deskTop);
    return () => {
      if (activeMountOwner === me) activeMountOwner = null;
    };
  }, [me]);

  if (top === null) return null;

  return createPortal(
    <div data-ground="recess" className="r2f-window" style={{ insetBlockStart: top }}>
      <StudioProvider>
        <StudioShell />
      </StudioProvider>
    </div>,
    document.body,
  );
}

function StudioShell() {
  const s = useStudio();
  return (
    <Surface>
      <div className="flex min-h-0 flex-1 flex-col">
        <StudioHeader />
        {s.mode === "bench" && <BenchMode />}
        {s.mode === "matrix" && <MatrixMode />}
        {s.mode === "proof" && <ProofSheetMode />}
      </div>
    </Surface>
  );
}
