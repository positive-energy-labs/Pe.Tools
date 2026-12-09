import { createContext, use, useId, type ReactNode } from "react";

/** The box overlays inside it anchor to: a subject (row, bar, frame) or a parent overlay. */
export const OverlayContext = createContext<{ name: string; subject: boolean } | null>(null);
/** React 19.2 ids (`_r_0_`) are valid dashed-ident characters. */
export const useAnchorName = () => `--pe${useId()}`;

/** The one floating face: ground's paint, and placement that flips before it shrinks (#1, L99). */
export const face =
  "text-ink bg-(--page) rounded-(--radius) shadow-(--shadow-float) inset-auto min-w-min [position-area:block-end_span-inline-end] [position-try-fallbacks:flip-block,flip-inline,flip-block_flip-inline] max-h-screen overscroll-contain [container-type:anchored]";

/**
 * Click popover (auto). `held` = manual + Escape. `hover` adds the 500/200 ms hover card; its
 * press-to-pin lives in `HintHost`. No placement props: below a control, beside a subject. Rows sit
 * in a column that reverses when the popover flips (#5), so the first row always faces the anchor.
 * `id` lets code open or close it by id, the same shape as `Dialog`.
 */
export function Popover(p: {
  id?: string;
  label: string;
  trigger: (t: { commandfor: string; command: string; interestfor?: string }) => ReactNode;
  hover?: boolean;
  held?: boolean;
  onToggle?: (open: boolean) => void;
  children: ReactNode;
}) {
  const [auto, name, at] = [useId(), useAnchorName(), use(OverlayContext)];
  const [id, subject] = [p.id ?? auto, at?.subject ? at.name : undefined];
  const area = subject ? "inline-end span-block-end" : "block-end span-inline-end";
  const [command, hover] = p.hover ? ["show-popover", id] : ["toggle-popover"];
  return (
    <>
      {p.trigger({ commandfor: id, command, interestfor: hover })}
      <div
        {...{ id, role: "dialog", "aria-label": p.label, popover: p.held ? "manual" : "auto" }}
        className={face}
        style={{ anchorName: name, positionAnchor: subject, positionArea: area }}
        onKeyDown={(e) => p.held && e.key === "Escape" && e.currentTarget.hidePopover()}
        onToggle={(e) => p.onToggle?.(e.newState === "open")}
      >
        <OverlayContext value={{ name, subject: false }}>
          <div className="flex flex-col [@container_anchored(fallback:flip-block)]:flex-col-reverse">
            {p.children}
          </div>
        </OverlayContext>
      </div>
    </>
  );
}

/** True while a light-dismiss popover or modal is open, so the frame's Escape yields (#18). Hints
 * never count: a stray hint must not cost the frame's Escape a second press. */
export const overlayOpen = () =>
  !!document.querySelector(":popover-open:not([popover=manual],[popover=hint]), dialog:modal");
