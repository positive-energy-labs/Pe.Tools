import { useCallback, type ReactNode } from "react";
import { X } from "lucide-react";
import { Docked } from "#/scene/picture/floaters";
import { Button } from "@pe/ui/write";

/** A notice stands over its line without moving the facts below it. */
function ReadoutLine({ children, notice }: { children?: ReactNode; notice?: ReactNode }) {
  return (
    <div className="grid min-h-row min-w-0 items-center *:col-start-1 *:row-start-1 *:truncate">
      <div className={notice != null ? "invisible" : undefined}>{children}</div>
      {notice != null ? <span role="status">{notice}</span> : null}
    </div>
  );
}

/** Selection replaces the summary in one dock; clearing it never owns a viewport move. */
export function PictureReadout({
  title,
  onClear,
  children,
  foot,
  summary,
  pending,
  retained,
}: {
  title?: ReactNode;
  onClear?: () => void;
  children: ReactNode;
  foot?: ReactNode;
  /** First body line. Pending and retained notices replace it without moving the facts. */
  summary?: ReactNode;
  pending?: string;
  retained?: string;
}) {
  const selected = title != null;
  // Native and non-passive: the picture's wheel listener skips the claimed event.
  const body = useCallback((node: HTMLDivElement | null) => {
    const at = node?.parentElement;
    if (!at) return;
    const wheel = (event: WheelEvent) => {
      event.preventDefault();
      node.scrollTop += event.deltaMode === 1 ? event.deltaY * 16 : event.deltaY;
    };
    at.addEventListener("wheel", wheel, { passive: false });
    return () => at.removeEventListener("wheel", wheel);
  }, []);
  return (
    <Docked corner="tl" label="picture readout">
      <section
        className="flex max-h-80 w-72 max-w-full min-w-0 flex-col"
        aria-label={selected ? "the selection" : "the picture"}
        data-picture-readout={selected ? "selection" : "picture"}
        aria-busy={pending != null || undefined}
      >
        <header
          className={`flex min-w-0 shrink-0 items-center gap-1 pl-1.5 font-strong ${selected ? "border-b border-line" : ""}`}
        >
          <div className="min-w-0 flex-1">
            <ReadoutLine notice={selected ? pending : undefined}>{title}</ReadoutLine>
          </div>
          {selected && onClear ? (
            <Button
              kind="quiet"
              iconOnly
              label="Clear the selection · Esc"
              icon={<X aria-hidden className="size-3.5" />}
              onPress={onClear}
            />
          ) : null}
        </header>
        <div ref={body} className="flex min-h-0 flex-1 flex-col gap-1 overflow-y-auto px-1.5 py-1">
          <ReadoutLine
            notice={
              selected ? retained : [pending, retained].filter(Boolean).join(" · ") || undefined
            }
          >
            {summary}
          </ReadoutLine>
          {children}
        </div>
        {foot ? <footer className="shrink-0 px-0.5 pb-0.5">{foot}</footer> : null}
      </section>
    </Docked>
  );
}
