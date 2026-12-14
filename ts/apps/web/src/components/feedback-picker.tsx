import { browserAddress } from "#/route/url";
import { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { Dialog, DialogContent, DialogTitle } from "@pe/ui/tactile";
import { Button, OutcomeLine, Textarea, useKeys } from "@pe/ui/write";
import { HotkeyCommand } from "#/components/lang/hotkey-command";
import { deliverFeedback, sendFeedback, type FeedbackReceipt } from "#/host/feedback";
import "./feedback-picker.css";

// Pick one element, write a note, send it with a cropped picture through the host, which keeps it
// first and hands it to PostHog second. A kept note that did not deliver says so and can retry.
type Grab = typeof import("react-grab/primitives");
type Rect = { x: number; y: number; width: number; height: number };
type Picked = {
  element: Element;
  rect: Rect;
  context: Awaited<ReturnType<Grab["getElementContext"]>>;
};

const PAD = 20;
const NOTE_LABEL = "feedback note";
/** Chrome the picture leaves out; the pick mark stays in so the crop shows what was meant. */
const CHROME = "data-feedback-chrome";
const START_FEEDBACK = "pe:start-feedback";
const NOTE = "pe-feedback-note";

/** Use the one picker from a tutorial or a message's own feedback control. */
export function startFeedback(element?: Element) {
  window.dispatchEvent(new CustomEvent(START_FEEDBACK, { detail: element }));
}

/** The picker: idle it draws nothing; the frame's line holds its cancel while picking. */
export function FeedbackPicker() {
  const grab = useRef<Grab | null>(null);
  const capture = useRef(0);
  const inflight = useRef(false);
  const [picking, setPicking] = useState(false);
  const [hover, setHover] = useState<Rect | null>(null);
  const [captured, setCaptured] = useState<Picked | null>(null);
  const [note, setNote] = useState("");
  const [kept, setKept] = useState<FeedbackReceipt | null>(null);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [cancelHost, setCancelHost] = useState<HTMLElement | null>(null);
  useEffect(() => {
    const update = () => setCancelHost(document.getElementById("pe-feedback-cancel"));
    update();
    const observer = new MutationObserver(update);
    observer.observe(document.body, { childList: true, subtree: true });
    return () => observer.disconnect();
  }, []);

  const close = () => {
    capture.current++;
    inflight.current = false;
    setPending(false);
    setPicking(false);
    setHover(null);
    setCaptured(null);
    setNote("");
    setKept(null);
    setError(null);
  };

  // A refusal keeps the popover and the typed note; a kept, undelivered note keeps its receipt.
  const run = async (work: () => Promise<FeedbackReceipt>) => {
    if (inflight.current) return;
    const attempt = capture.current;
    inflight.current = true;
    setPending(true);
    setError(null);
    try {
      const receipt = await work();
      if (attempt !== capture.current) return;
      if (receipt.delivery === "accepted") close();
      else setKept(receipt);
    } catch (err) {
      if (attempt !== capture.current) return;
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      if (attempt === capture.current) {
        inflight.current = false;
        setPending(false);
      }
    }
  };
  const submit = () => {
    if (!captured || !note.trim() || kept || inflight.current) return;
    const { context, rect } = captured;
    void run(async () => {
      const picture = await snapshot(rect).then(
        (dataUrl) => ({ dataUrl, error: null }),
        (err: unknown) => ({ dataUrl: null, error: String(err) }),
      );
      return sendFeedback({
        comment: note.trim(),
        url: browserAddress().href,
        selector: context.selector,
        component: context.componentName,
        components: context.stack.map((f) => f.functionName).filter((n): n is string => !!n),
        html: context.htmlPreview.slice(0, 4000),
        // react-grab's bounds carry borderRadius; the contract's rect is strict (four numbers).
        rect: { x: rect.x, y: rect.y, width: rect.width, height: rect.height },
        viewport: { width: innerWidth, height: innerHeight, dpr: devicePixelRatio },
        picture: picture.dataUrl,
        picture_error: picture.error,
      });
    });
  };

  useEffect(() => {
    const start = (event: Event) => {
      const element = (event as CustomEvent<Element | undefined>).detail;
      close();
      setPicking(true);
      if (!element) return;
      const attempt = capture.current;
      void import("react-grab/primitives")
        .then(async (g) => {
          grab.current = g;
          const context = await g.getElementContext(element);
          if (attempt === capture.current && element.isConnected)
            setCaptured({ element, rect: g.getElementBounds(element), context });
        })
        .catch((error) => {
          console.warn(
            "ts/apps/web/src/components/feedback-picker.tsx: fallback after failure",
            error,
          );
          /* The regular picker remains available when direct capture fails. */
        });
    };
    window.addEventListener(START_FEEDBACK, start);
    return () => {
      capture.current++;
      window.removeEventListener(START_FEEDBACK, start);
    };
  }, []);

  // Bound only while picking: idle, it would sit beside the route's own Escape on the document.
  useKeys([{ chord: "Escape", label: "cancel feedback", run: close }], undefined, {
    enabled: picking && !captured,
  });

  useEffect(() => {
    if (!picking || captured) return;
    let live = true;
    void import("react-grab/primitives").then((g) => live && (grab.current = g));
    const chrome = (target: EventTarget | null) =>
      target instanceof Element && !!target.closest(`[${CHROME}]`);
    const at = (e: MouseEvent) =>
      grab.current?.getElementAtPoint(e.clientX, e.clientY, {
        filter: (el) => grab.current!.isElementGrabbable(el) && !chrome(el),
      }) ?? null;
    const move = (e: PointerEvent) => {
      const el = at(e);
      setHover(el ? grab.current!.getElementBounds(el) : null);
    };
    const click = (e: MouseEvent) => {
      if (chrome(e.target)) return;
      e.preventDefault();
      e.stopPropagation();
      const el = at(e);
      if (!el || !grab.current) return;
      const g = grab.current;
      // ponytail: no freeze() — it halts every React update, including this popover.
      void g
        .getElementContext(el)
        .then((context) => setCaptured({ element: el, rect: g.getElementBounds(el), context }));
    };
    const swallow = (e: Event) => !chrome(e.target) && e.preventDefault();
    window.addEventListener("pointermove", move, true);
    window.addEventListener("click", click, true);
    window.addEventListener("pointerdown", swallow, true);
    return () => {
      live = false;
      window.removeEventListener("pointermove", move, true);
      window.removeEventListener("click", click, true);
      window.removeEventListener("pointerdown", swallow, true);
    };
  }, [picking, captured]);

  const box = captured?.rect ?? hover;
  const cancel = (
    <HotkeyCommand
      label="cancel feedback"
      word="Cancel"
      hotkey="Escape"
      invoke={close}
      hint="Stop picking without sending a note"
    />
  );
  return (
    <>
      {box && (
        <div
          className="pe-pick-mark"
          style={{ left: box.x, top: box.y, width: box.width, height: box.height }}
        />
      )}
      {picking && (
        <span
          {...{ [CHROME]: "" }}
          data-react-grab-ignore
          className={cancelHost ? undefined : "pe-feedback-float"}
        >
          {cancelHost ? createPortal(cancel, cancelHost) : cancel}
        </span>
      )}
      <Dialog
        open={captured !== null}
        closeOnOutsidePress={false}
        onOpenChange={(open) => {
          if (!open) close();
        }}
      >
        <DialogContent
          id={NOTE}
          aria-label={NOTE_LABEL}
          {...{ [CHROME]: "" }}
          className="grid gap-gutter"
        >
          <DialogTitle>{NOTE_LABEL}</DialogTitle>
          {captured && (
            <div {...{ [CHROME]: "" }} className="flex w-80 flex-col gap-2">
              <span className="font-mono text-ink-2">
                {captured.context.componentName ?? captured.element.tagName.toLowerCase()}
              </span>
              <Textarea
                value={note}
                placeholder="What's wrong or what should change?"
                onChange={(e) => setNote(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key !== "Enter" || e.shiftKey || e.nativeEvent.isComposing) return;
                  e.preventDefault();
                  submit();
                }}
              />
              {kept && kept.delivery !== "accepted" ? (
                <OutcomeLine
                  kind="refused"
                  text={`kept ${kept.feedbackId.slice(0, 8)}, ${kept.delivery === "failed" ? "not delivered" : "delivery unconfirmed"}: ${kept.error}; the note is on this host, deliver it again or close`}
                />
              ) : null}
              {error && <OutcomeLine kind="error" text={error} />}
              <div className="flex justify-end gap-2">
                <Button label="cancel" hint="Drop this note" onPress={close} />
                {kept ? (
                  <Button
                    kind="commit"
                    label="deliver again"
                    busy={pending}
                    onPress={() => void run(() => deliverFeedback(kept.feedbackId))}
                    hint="Hand the note this host kept to PostHog again; the browser does not resend it"
                  />
                ) : (
                  <Button
                    kind="commit"
                    label="send"
                    busy={pending}
                    refusal={note.trim() ? null : "Write a note first"}
                    onPress={submit}
                    hint="Send this note and a picture of the marked element to PostHog"
                  />
                )}
              </div>
            </div>
          )}
        </DialogContent>
      </Dialog>
    </>
  );
}

/** Rasterize the page with the pick mark, crop to it plus padding, encode WebP. */
async function snapshot(rect: Rect) {
  const { domToCanvas } = await import("modern-screenshot");
  const scale = Math.min(devicePixelRatio, 2);
  const page = await domToCanvas(document.documentElement, {
    scale,
    width: innerWidth,
    height: innerHeight,
    filter: (node) =>
      !(
        node instanceof Element &&
        (node.hasAttribute(CHROME) || node.getAttribute("aria-label") === NOTE_LABEL)
      ),
  });
  const x = Math.max(0, rect.x - PAD);
  const y = Math.max(0, rect.y - PAD);
  const w = Math.min(innerWidth, rect.x + rect.width + PAD) - x;
  const h = Math.min(innerHeight, rect.y + rect.height + PAD) - y;
  const out = document.createElement("canvas");
  out.width = Math.round(w * scale);
  out.height = Math.round(h * scale);
  out
    .getContext("2d")!
    .drawImage(page, x * scale, y * scale, w * scale, h * scale, 0, 0, out.width, out.height);
  const dataUrl = out.toDataURL("image/webp", 0.8);
  // Matches the host's ANALYTICS_PAYLOAD_BUDGET; the note still sends without its picture.
  if (dataUrl.length > 256 * 1024) throw new Error(`picture too large (${dataUrl.length} chars)`);
  return dataUrl;
}
