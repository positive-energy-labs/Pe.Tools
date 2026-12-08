import { reachProps } from "./reach";
import type { Tone } from "../../lib/token";
/** Every control that acts. `label` is its name (and its tooltip when it draws only a glyph);
 *  `refusal` keeps it focusable, inert, and says why. No children draws an icon-only square. */
import {
  isValidElement,
  createContext,
  useCallback,
  useContext,
  useRef,
  useState,
  type ComponentProps,
  type MouseEvent,
  type ReactElement,
  type ReactNode,
} from "react";
import { ArrowLeft, ArrowRight, ExternalLink, type LucideIcon } from "lucide-react";

import { Tooltip, TooltipTrigger, TooltipContent } from "./tooltip";
import { Popover, PopoverContent } from "./popover-internal";
import { OutcomeLine, type OutcomeLineProps } from "./outcome";
import { useWork } from "./work";

import "./button.css";

const NAV_ICON = { back: ArrowLeft, forward: ArrowRight, out: ExternalLink };
/** Row action slots draw glyphs even when a composed control supplies words. */
export const ButtonIcon = createContext<LucideIcon | null>(null);
/** A container whose buttons read as its own furniture (a list bar, a popup list's footer, a
 *  floater, a row's second line, a search field's chips) sets their kind once; a button there
 *  states `kind` only to differ. */
export const ButtonKind = createContext<"quiet" | "framed" | null>(null);

/** A composing surface supplies state; its button owns the anchored overlay. */
export const ButtonOutcome = createContext<OutcomeLineProps | null>(null);

export type ButtonProps = Omit<
  ComponentProps<"button">,
  "className" | "title" | "aria-label" | "aria-pressed" | "aria-busy" | "disabled"
> &
  (
    | { kind?: "quiet" | "framed" | "commit"; direction?: never }
    | { kind: "nav"; direction: keyof typeof NAV_ICON }
  ) & {
    label: string;
    refusal?: string | null;
    busy?: boolean;
    onPress?: () => void | Promise<OutcomeLineProps | { message: string } | null | void>;
    reason?: string;
    pressed?: boolean;
    icon?: LucideIcon | ReactElement;
    "data-tone"?: Tone;
    /** A link's address: the control is an anchor, so open-in-new-tab and copy-address go there,
     *  while a plain press runs `onPress` in place. An anchor takes none of the button-only
     *  element props (`type`, a forwarded `ref`, other handlers): only the ones named here. */
    href?: string;
  };

export function Button({
  label,
  refusal,
  busy: suppliedBusy,
  onPress,
  reason,
  pressed,
  icon,
  kind: kindProp,
  direction,
  children,
  type,
  onClick,
  id,
  href,
  "data-tone": toneProp,
  ...props
}: ButtonProps) {
  const compactIcon = useContext(ButtonIcon);
  if (compactIcon) {
    icon ??= compactIcon;
    children = undefined;
  }
  const iconOnly = children == null || children === false;
  // The plain action button is framed (design ledger 2026-10-12: hairline, no fill); an icon-only
  // press stays quiet. A container sets `ButtonKind`; a lone link says `kind="quiet"`.
  const contained = useContext(ButtonKind);
  const kind = kindProp ?? contained ?? (iconOnly ? "quiet" : "framed");
  const [pending, setPending] = useState(false);
  const [outcome, setOutcome] = useState<OutcomeLineProps | null>(null);
  const shownOutcome = useContext(ButtonOutcome) ?? outcome;
  const anchor = useRef<HTMLElement | null>(null);
  const outcomeAnchor = useCallback(() => {
    const control = anchor.current;
    if (!control) return null;
    return {
      contextElement: control,
      getBoundingClientRect: () => {
        const rect = control.getBoundingClientRect();
        const box =
          control.closest("form, fieldset, [role=group]")?.getBoundingClientRect() ?? rect;
        // Flipping clears the whole editing box, not just its bottom-row button.
        return new DOMRect(rect.x, box.y, rect.width, box.height);
      },
    };
  }, []);
  const [host, setHost] = useState<HTMLSpanElement | null>(null);
  const running = useRef(false);
  const busy = suppliedBusy || pending;
  useWork(busy, `${label}…`);
  const inert = refusal != null || busy === true;
  const actionFailed = "The action didn’t finish.";
  const reportError = (error: unknown) =>
    setOutcome({
      kind: "error",
      label: actionFailed,
      detail: error instanceof Error ? error.message : String(error),
    });
  const press = (event: MouseEvent<HTMLButtonElement & HTMLAnchorElement>) => {
    // A link's modified or secondary click is the browser's: a new tab, a new window, a download.
    const browser = event.button !== 0 || event.ctrlKey || event.metaKey || event.shiftKey;
    if (href != null && !inert && browser) return;
    if (inert || running.current) return void (href != null && event.preventDefault());
    setOutcome(null);
    try {
      const clicked = onClick?.(event);
      const result = onPress && !event.defaultPrevented ? onPress() : clicked;
      // A plain press of a link runs in place.
      if (href != null) event.preventDefault();
      if (!result || typeof result.then !== "function") return;
      running.current = true;
      setPending(true);
      void result
        .then(
          (value) =>
            setOutcome(
              value && "message" in value
                ? { kind: "refused", label: actionFailed, detail: value.message }
                : // A handled refusal can resolve void. Only an explicit outcome claims success.
                  value || null,
            ),
          reportError,
        )
        .finally(() => {
          running.current = false;
          setPending(false);
        });
    } catch (error) {
      reportError(error);
    }
  };
  const tone = toneProp ?? (kind === "commit" && !inert ? "commit" : undefined);
  const Glyph = direction ? NAV_ICON[direction] : icon;
  const tipped = Glyph != null || iconOnly || refusal !== undefined || reason != null;
  const tip = refusal ?? reason ?? (Glyph != null || iconOnly ? label : null);
  const named = busy ? `${label}…` : label;
  const attributes = {
    ...reachProps(),
    className:
      kind === "framed" || kind === "commit" ? "dl-button dl-control t-small" : "dl-button t-small",
    "data-kind": kind,
    "data-icon-only": iconOnly ? "" : undefined,
    "data-tone": tone,
    "data-fill": tone === "commit" ? "solid" : undefined,
    "data-wash": toneProp ? "" : undefined,
    "aria-label": named,
    "aria-pressed": pressed,
    "aria-disabled": inert || undefined,
    // A refused verb says why without a hover: the reason is the control's own description.
    "aria-description": refusal ?? undefined,
    "aria-busy": busy || undefined,
    onClick: press,
    ...(!tipped && id ? { id } : {}),
    ref: (node: HTMLElement | null) => void (anchor.current = node),
  };
  const content = (
    <>
      {Glyph == null ? null : isValidElement(Glyph) ? (
        Glyph
      ) : (
        <GlyphOf icon={Glyph as LucideIcon} />
      )}
      {typeof children === "string" ? (
        <span className="dl-button-label">{busy ? `${children}…` : children}</span>
      ) : (
        (children as ReactNode)
      )}
    </>
  );
  const button =
    href == null ? (
      <button
        type={type ?? "button"}
        {...attributes}
        {...props}
        ref={(node) => {
          anchor.current = node;
          if (typeof props.ref === "function") return props.ref(node);
          if (props.ref) props.ref.current = node;
        }}
      >
        {content}
      </button>
    ) : (
      <a href={href} {...attributes}>
        {content}
      </a>
    );
  const control = !tipped ? (
    button
  ) : (
    <Tooltip>
      {/* Base UI needs the composing trigger's id to identify its hovered button. */}
      <TooltipTrigger render={button} id={id} />
      {tip == null ? null : <TooltipContent>{tip}</TooltipContent>}
    </Tooltip>
  );
  // The outcome is a DOM descendant of the control that asked (locators, a11y tree, locality);
  // it is still positioned on the overlay plane, so it never takes layout.
  return (
    <span className="contents" data-slot="button-host" ref={setHost}>
      {control}
      {shownOutcome && host && (
        <Popover key={shownOutcome.label} open onOpenChange={(open) => !open && setOutcome(null)}>
          <PopoverContent
            className="dl-button-outcome"
            anchor={outcomeAnchor}
            container={host}
            side="bottom"
            collisionAvoidance={{ side: "flip", align: "shift", fallbackAxisSide: "none" }}
            initialFocus={false}
          >
            <OutcomeLine {...shownOutcome} />
          </PopoverContent>
        </Popover>
      )}
    </span>
  );
}

function GlyphOf({ icon: Glyph }: { icon: LucideIcon }) {
  return <Glyph strokeWidth={1.75} aria-hidden />;
}

/** A labelled lane of buttons; blast radius is a label, never a hue. */
export function ActionGroup({
  title,
  radius,
  children,
}: {
  title: string;
  radius?: string;
  children: ReactNode;
}) {
  return (
    <div>
      <div className="mb-1.5 flex items-baseline gap-1.5 border-b border-line pb-[3px]">
        <span className="t-small t-upper text-ink">{title}</span>
        {radius != null ? <span className="t-small face-mono text-ink-2">{radius}</span> : null}
      </div>
      <div className="flex flex-wrap items-start gap-1.5">{children}</div>
    </div>
  );
}

export * from "./button-group";
export * from "../anatomy/press-content";
