import {
  Component,
  createContext,
  Suspense,
  useCallback,
  useContext,
  useEffect,
  useRef,
  useState,
  type Context,
  type Key,
  type ReactNode,
} from "react";
import { createPortal } from "react-dom";
import { RegistryContext } from "@effect/atom-react";
import { KeyScope } from "@pe/kit/keys";
import { cn } from "../../lib/utils";
import { AttentionDocument, picture as pictureAtom } from "./attention";
import { Button } from "./button";
import { ButtonGroup } from "./button-group";
import { Floater, type FloaterSpec } from "./floater";
import { OutcomeDetails } from "./outcome";
import { PaneCrumb, type CrumbSegment } from "./pane-crumb";
import { PaneSlot, type Ground, type PaneSlots } from "./pane-split";
import { PaneStrip, type PaneStripProps } from "./pane-strip";
import { SubjectBox } from "./popover";
import { Rail } from "./rail";
import { Scroll } from "./scroll";
import { TooltipHint } from "./tooltip";
import { TeachPane, TeachRegion, teachText, useTeach } from "./use-teach";
import { Work, WorkContext, useWorkOwner, workAttributes } from "./work";

import "./lang.css";
import "./pane.css";

export * from "./layout-graph";
export * from "./move";
export * from "./work";
export { PANE_OBSTACLES, type FloaterSpec } from "./floater";
export {
  PaneFloorBoundary,
  PaneRailTitle,
  PaneSplit,
  type Ground,
  type PaneCollapseSpec,
  type PaneItem,
  type PaneRail,
  type PaneSide,
  type PaneSizeSpec,
  type PaneSlots,
  type PaneSolved,
  type PaneSplitProps,
} from "./pane-split";
export { type PaneStripProps, type StripOption } from "./pane-strip";

export type PaneProps = {
  id?: string;
  title?: ReactNode;
  name?: boolean;
  meta?: ReactNode;
  help?: ReactNode;
  actions?: ReactNode;
  fit?: "line" | "wrap";
  leadingActions?: ReactNode;
  titleAlign?: "start" | "center";
  tabs?: ReactNode;
  scroll?: "auto" | "clip" | "visible";
  flush?: boolean;
  ground?: Ground;
  head?: boolean;
  boundaryKey?: Key;
  onRetry?: () => void;
  busy?: boolean;
  overlay?: ReactNode;
  slots?: PaneSlots;
  children: ReactNode;
} & PaneStripProps &
  ({ picture: true; legend: ReactNode } | { picture?: false; legend?: never });

type ReadoutIdentity = { subject?: ReactNode; title?: ReactNode; onClear?: () => void };
export const PictureContext: Context<{ selected: boolean; box: () => DOMRect | null } | null> =
  createContext<{ selected: boolean; box: () => DOMRect | null } | null>(null);
export const PictureReadoutContext: Context<((identity: ReadoutIdentity) => () => void) | null> =
  createContext<((identity: ReadoutIdentity) => () => void) | null>(null);

const PaneFaultContext = createContext<((error: unknown) => void) | null>(null);
const PaneOverlayContext = createContext<HTMLDivElement | null>(null);
const INTERACTIVE = "a,button,input,select,textarea,[contenteditable='true'],[tabindex]";

export function PaneFaultProvider({
  onFault,
  children,
}: {
  onFault: (error: unknown) => void;
  children: ReactNode;
}) {
  return <PaneFaultContext value={onFault}>{children}</PaneFaultContext>;
}

export function PaneOverlay({
  label,
  place = "tr",
  children,
}: {
  label: string;
  place?: FloaterSpec["place"];
  children: ReactNode;
}) {
  const host = useContext(PaneOverlayContext);
  const node = (
    <Floater
      spec={{
        key: label,
        kind: "legend",
        label,
        place,
        open: true,
        onOpenChange: () => {},
        render: () => children,
      }}
    />
  );
  return host ? createPortal(node, host) : node;
}

export function PaneLoading({ what }: { what?: ReactNode }) {
  const [timedOut, setTimedOut] = useState(false);
  useEffect(() => {
    const t = window.setTimeout(() => setTimedOut(true), 15_000);
    return () => clearTimeout(t);
  }, []);
  if (timedOut)
    throw new Error("The page module or data did not load after 15s. Retry to load it again.");
  return <Work label={typeof what === "string" ? `loading ${what}…` : "loading…"} />;
}

class PaneErrorBoundary extends Component<
  {
    what?: ReactNode;
    onRetry?: () => void;
    onFault?: ((error: unknown) => void) | null;
    children: ReactNode;
  },
  { error: unknown }
> {
  state: { error: unknown } = { error: null };
  static getDerivedStateFromError(error: unknown) {
    return { error };
  }
  componentDidCatch(error: unknown) {
    this.props.onFault?.(error);
  }
  render() {
    const { error } = this.state;
    if (error == null) return this.props.children;
    const detail =
      error instanceof Error
        ? error.message
        : typeof error === "string"
          ? error
          : JSON.stringify(error);
    return (
      <div role="alert" className="flex flex-col items-start gap-2 p-(--gutter) t-small text-ink">
        <p className="m-0 font-semibold">{this.props.what ?? "This pane"} didn’t load.</p>
        <OutcomeDetails detail={detail} />
        <Button
          kind="framed"
          label="retry"
          onPress={() => {
            this.setState({ error: null });
            this.props.onRetry?.();
          }}
        >
          retry
        </Button>
      </div>
    );
  }
}

export function Pane({
  id,
  title,
  name,
  meta,
  help,
  actions,
  fit = "line",
  leadingActions,
  titleAlign = "start",
  tabs,
  scroll = "auto",
  flush = false,
  ground,
  head = true,
  boundaryKey,
  onRetry,
  busy,
  overlay,
  slots,
  modes,
  floaters,
  layers,
  picture,
  legend,
  children,
}: PaneProps) {
  const rootRef = useRef<HTMLElement | null>(null);
  const [fieldEl, setFieldEl] = useState<HTMLDivElement | null>(null);
  const [readout, setReadout] = useState<ReadoutIdentity | null>(null);
  const onFault = useContext(PaneFaultContext);
  const stage = useContext(PictureContext);
  const attentionDoc = useContext(AttentionDocument);
  const registry = useContext(RegistryContext);
  const { register: registerWork, labels: registered } = useWorkOwner();

  const teachId = useTeach(
    { kind: "region", label: typeof title === "string" ? title : teachText(title) || id || "" },
    true,
    rootRef,
  );
  const registerReadout = useCallback((identity: ReadoutIdentity) => {
    setReadout(identity);
    return () => setReadout((cur) => (cur === identity ? null : cur));
  }, []);
  const pictureBox = useCallback(
    () => stage?.box() ?? rootRef.current?.getBoundingClientRect() ?? null,
    [stage],
  );

  useEffect(() => {
    if (!picture || !attentionDoc) return;
    const atom = pictureAtom(attentionDoc);
    registry.set(atom, { box: pictureBox });
    return () => registry.set(atom, { box: null });
  }, [picture, attentionDoc, registry, pictureBox]);

  const work = busy ? ["reading…", ...registered] : registered;
  const hasStrip =
    (modes?.options.length ?? 0) > 0 ||
    (floaters?.length ?? 0) > 0 ||
    (layers?.options.length ?? 0) > 0;
  const hasTrail = (slots?.head?.length ?? 0) > 0 || actions != null || hasStrip;
  const showHeader =
    head && (title != null || meta != null || leadingActions != null || tabs != null || hasTrail);

  const crumbs: CrumbSegment[] = [];
  if (picture) {
    if (title != null) crumbs.push({ kind: "scope", label: title });
    if (readout?.subject != null)
      crumbs.push({ kind: "subject", label: readout.subject, onPress: readout.onClear });
    if (readout?.title != null && (stage?.selected ?? true))
      crumbs.push({ kind: "selection", label: readout.title });
  }

  const titleBlock = tabs ?? (
    <>
      {title != null || crumbs.length > 0 ? (
        <TooltipHint content={help}>
          <h2
            data-slot="pane-title"
            data-heading={name ? "name" : undefined}
            data-help={help != null ? "" : undefined}
            className={cn(
              "m-0 min-w-0 truncate leading-(--type-title-line-height) font-semibold text-ink",
              name
                ? "face-display text-[length:var(--type-title-size)] tracking-[-0.01em]"
                : "t-small",
              help != null &&
                "cursor-help underline decoration-line-2 decoration-dotted underline-offset-[0.2em]",
            )}
          >
            {picture ? <PaneCrumb segments={crumbs} /> : title}
          </h2>
        </TooltipHint>
      ) : null}
      {meta != null ? (
        <TooltipHint content={typeof meta === "string" ? meta : undefined}>
          <span className="min-w-0 truncate face-mono t-small text-ink-mute">{meta}</span>
        </TooltipHint>
      ) : null}
    </>
  );

  const trailEl = hasTrail ? (
    <div
      data-slot="pane-actions"
      className="flex min-w-0 items-center gap-2 [&>*+*]:border-l [&>*+*]:border-line [&>*+*]:pl-2"
    >
      <PaneSlot at="head" items={slots?.head} />
      {actions != null ? <ButtonGroup>{actions}</ButtonGroup> : null}
      {hasStrip ? <PaneStrip modes={modes} floaters={floaters} layers={layers} /> : null}
    </div>
  ) : null;

  const content = (
    <PaneErrorBoundary key={boundaryKey} what={title} onRetry={onRetry} onFault={onFault}>
      <Suspense fallback={<PaneLoading what={title} />}>{children}</Suspense>
    </PaneErrorBoundary>
  );

  return (
    <TeachPane value={undefined}>
      <TeachRegion value={teachId}>
        <WorkContext value={registerWork}>
          <PictureReadoutContext value={picture ? registerReadout : null}>
            <SubjectBox box={picture ? pictureBox : null}>
              <KeyScope id={id ?? "pane"} element={rootRef}>
                <section
                  ref={rootRef}
                  tabIndex={-1}
                  aria-label={typeof title === "string" ? title : undefined}
                  data-slot="pane"
                  data-pane-id={id}
                  data-surface={ground}
                  data-picture={picture || undefined}
                  data-teach-id={teachId}
                  onPointerDownCapture={(e) => {
                    // A press on the pane's own ground focuses the pane, so its keys apply.
                    const hit = (e.target as Element).closest(INTERACTIVE);
                    if (!hit || hit === rootRef.current)
                      rootRef.current?.focus({ preventScroll: true });
                  }}
                  className="relative flex size-full min-h-0 min-w-0 flex-col overflow-clip"
                  {...workAttributes("pane", work)}
                >
                  {showHeader ? (
                    <div
                      data-slot="pane-header"
                      data-title-align={titleAlign}
                      data-fit={fit}
                      className="shrink-0"
                    >
                      <Rail
                        size="control"
                        fit={fit}
                        lead={
                          titleAlign === "center" ? (
                            leadingActions
                          ) : (
                            <>
                              {leadingActions}
                              {titleBlock}
                            </>
                          )
                        }
                        center={titleAlign === "center" ? titleBlock : undefined}
                        trail={trailEl}
                      />
                    </div>
                  ) : null}
                  <div
                    ref={setFieldEl}
                    data-slot="pane-field"
                    className="relative flex min-h-0 min-w-0 flex-1 flex-col"
                  >
                    <PaneOverlayContext value={fieldEl}>
                      {scroll === "auto" ? (
                        <Scroll
                          data-slot="pane-body"
                          className="relative flex min-h-0 min-w-0 flex-1 flex-col"
                          fieldClassName={flush ? "p-0" : "p-(--gutter)"}
                        >
                          {content}
                        </Scroll>
                      ) : (
                        <div
                          data-slot="pane-body"
                          className={cn(
                            "relative flex min-h-0 min-w-0 flex-1 flex-col",
                            scroll === "clip" ? "overflow-hidden" : "overflow-visible",
                            !flush && "p-(--gutter)",
                          )}
                        >
                          {content}
                        </div>
                      )}
                      {overlay != null ? (
                        <PaneOverlay label="pane overlay" place="tr">
                          {overlay}
                        </PaneOverlay>
                      ) : null}
                      {floaters
                        ?.filter((s) => s.open)
                        .map((s) => (
                          <Floater key={s.key} spec={s} />
                        ))}
                      {picture && legend != null ? (
                        <PaneOverlay label="picture legend" place="bl">
                          <div data-slot="pane-legend">{legend}</div>
                        </PaneOverlay>
                      ) : null}
                      {registered.length > 0 && !busy ? (
                        <div
                          data-slot="pane-work"
                          role="status"
                          className="pointer-events-none absolute start-(--gutter) bottom-(--gutter) z-[calc(var(--z-popup)+1)] h-(--control-h) max-w-[calc(100%-var(--gutter)*2)] truncate bg-(--pe-artifact) px-(--space-unit) leading-(--control-h) t-small text-ink-2"
                        >
                          {registered.join(" · ")}
                        </div>
                      ) : null}
                    </PaneOverlayContext>
                  </div>
                  <PaneSlot at="foot" items={slots?.foot} />
                </section>
              </KeyScope>
            </SubjectBox>
          </PictureReadoutContext>
        </WorkContext>
      </TeachRegion>
    </TeachPane>
  );
}
