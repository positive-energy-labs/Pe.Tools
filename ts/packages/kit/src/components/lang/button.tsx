import {
  createContext,
  isValidElement,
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

import type { Tone } from "../../lib/token";
import { tv } from "../../lib/tv";
import { OutcomeLine, type OutcomeLineProps } from "./outcome";
import { Popover, PopoverContent } from "./popover-internal";
import { reachProps } from "./reach";
import { Tooltip, TooltipContent, TooltipTrigger } from "./tooltip";
import { useWork } from "./work";

import "./lang.css";

const NAV_ICON = { back: ArrowLeft, forward: ArrowRight, out: ExternalLink };
const ACTION_FAILED = "The action didn’t finish.";

const buttonRecipe = tv({
  base: "inline-flex min-w-0 max-w-full cursor-pointer items-center gap-1 rounded-control border border-solid t-small text-ink-2 no-underline aria-pressed:border-line-2 aria-pressed:bg-(--pe-select) aria-pressed:text-ink aria-disabled:cursor-not-allowed aria-disabled:italic aria-disabled:text-ink-mute disabled:cursor-not-allowed disabled:italic disabled:text-ink-mute [&>svg]:size-[13px] [&>svg]:shrink-0 data-[colhead-trigger]:h-(--item-h) data-[colhead-trigger]:border-transparent data-[colhead-trigger]:bg-transparent data-[colhead-trigger]:px-[calc(var(--item-pad-x)-1px)] data-[colhead-trigger]:hover:border-line-2 data-[colhead-trigger]:hover:bg-line/20 data-[colhead-trigger]:data-[popup-open]:border-line-2 data-[colhead-trigger]:data-[popup-open]:bg-line/20",
  variants: {
    kind: {
      quiet: "border-transparent bg-transparent hover:not-disabled:not-aria-disabled:text-ink",
      framed:
        "min-h-(--control-h) border-line bg-(--pe-artifact) px-(--control-pad-x) text-ink aria-[pressed=false]:text-ink-2 aria-pressed:border-ink-2 aria-pressed:shadow-(--shadow-well) aria-disabled:bg-transparent disabled:bg-transparent data-[wash]:border-[color-mix(in_srgb,var(--tone)_55%,transparent)] data-[wash]:bg-[color-mix(in_srgb,var(--tone)_10%,var(--pe-on))] data-[wash]:text-(--tone)",
      commit:
        "min-h-(--control-h) border-commit px-(--control-pad-x) [--focus-offset:2px] aria-disabled:border-line aria-disabled:bg-transparent disabled:border-line disabled:bg-transparent",
      nav: "border-transparent bg-transparent text-nav hover:not-disabled:not-aria-disabled:bg-(--pe-hover) hover:not-disabled:not-aria-disabled:text-ink hover:not-disabled:not-aria-disabled:underline hover:not-disabled:not-aria-disabled:decoration-2 hover:not-disabled:not-aria-disabled:underline-offset-[3px]",
    },
    iconOnly: {
      true: "aspect-square h-(--control-h) flex-none justify-center p-0 [&>svg]:size-4",
      false: "",
    },
  },
});

/** Row action slots draw glyphs even when a composed control supplies words. */
export const ButtonIcon = createContext<LucideIcon | null>(null);
/** A container whose buttons read as its own furniture sets their kind once. */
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
    /** A link's address: renders an anchor so open-in-new-tab works while plain press runs `onPress`. */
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
  const kind = kindProp ?? useContext(ButtonKind) ?? (iconOnly ? "quiet" : "framed");
  const framed = kind === "framed" || kind === "commit";
  const [pending, setPending] = useState(false);
  const [outcome, setOutcome] = useState<OutcomeLineProps | null>(null);
  const shownOutcome = useContext(ButtonOutcome) ?? outcome;
  const anchor = useRef<HTMLElement | null>(null);
  const [host, setHost] = useState<HTMLSpanElement | null>(null);
  const running = useRef(false);
  const busy = suppliedBusy || pending;
  useWork(busy, `${label}…`);
  const inert = refusal != null || busy === true;

  const outcomeAnchor = useCallback(() => {
    const el = anchor.current;
    if (!el) return null;
    return {
      contextElement: el,
      getBoundingClientRect: () => {
        const r = el.getBoundingClientRect();
        const box = el.closest("form, fieldset, [role=group]")?.getBoundingClientRect() ?? r;
        return new DOMRect(r.x, box.y, r.width, box.height);
      },
    };
  }, []);

  const reportError = (error: unknown) =>
    setOutcome({
      kind: "error",
      label: ACTION_FAILED,
      detail: error instanceof Error ? error.message : String(error),
    });

  const press = (event: MouseEvent<HTMLButtonElement & HTMLAnchorElement>) => {
    const browser = event.button !== 0 || event.ctrlKey || event.metaKey || event.shiftKey;
    if (href != null && !inert && browser) return;
    if (inert || running.current) return void (href != null && event.preventDefault());
    setOutcome(null);
    try {
      const clicked = onClick?.(event);
      const result = onPress && !event.defaultPrevented ? onPress() : clicked;
      if (href != null) event.preventDefault();
      if (!result || typeof result.then !== "function") return;
      running.current = true;
      setPending(true);
      void result
        .then(
          (value) =>
            setOutcome(
              value && "message" in value
                ? { kind: "refused", label: ACTION_FAILED, detail: value.message }
                : value || null,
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
  const attributes = {
    ...reachProps(),
    "data-slot": "button",
    "data-framed": framed ? "" : undefined,
    "data-control-frame": framed ? "" : undefined,
    className: buttonRecipe({ kind, iconOnly }),
    "data-kind": kind,
    "data-icon-only": iconOnly ? "" : undefined,
    "data-tone": tone,
    "data-fill": tone === "commit" ? "solid" : undefined,
    "data-wash": toneProp ? "" : undefined,
    "aria-label": busy ? `${label}…` : label,
    "aria-pressed": pressed,
    "aria-disabled": inert || undefined,
    "aria-description": refusal ?? undefined,
    "aria-busy": busy || undefined,
    onClick: press,
    ...(!tipped && id ? { id } : {}),
    ref: (node: HTMLElement | null) => void (anchor.current = node),
  };

  const Icon = Glyph != null && !isValidElement(Glyph) ? (Glyph as LucideIcon) : null;
  const content = (
    <>
      {isValidElement(Glyph) ? Glyph : Icon ? <Icon strokeWidth={1.75} aria-hidden /> : null}
      {typeof children === "string" ? (
        <span data-slot="button-label" className="min-w-0 truncate">
          {busy ? `${children}…` : children}
        </span>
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

  return (
    <span
      className="contents [&>[data-base-ui-portal]]:absolute [&>[data-base-ui-portal]]:size-0"
      data-slot="button-host"
      ref={setHost}
    >
      {!tipped ? (
        button
      ) : (
        <Tooltip>
          <TooltipTrigger render={button} id={id} />
          {tip == null ? null : <TooltipContent>{tip}</TooltipContent>}
        </Tooltip>
      )}
      {shownOutcome && host && (
        <Popover key={shownOutcome.label} open onOpenChange={(open) => !open && setOutcome(null)}>
          <PopoverContent
            className="max-h-(--available-height) w-max max-w-[min(20rem,var(--available-width))] p-1"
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

export * from "./button-group";
export * from "../anatomy/press-content";
