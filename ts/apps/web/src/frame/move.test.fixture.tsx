import "../styles.css";
import { useState } from "react";
import { flushSync } from "react-dom";
import { createRoot } from "react-dom/client";
import { move, piece, type Landed } from "@pe/kit/lang/move";

/** The fixture page for `move.test.ts`: a few pieces on a real engine, driven through `window.S`. */
type State = { right: boolean; open: boolean; ghost: boolean; extra: boolean };
const START: State = { right: false, open: false, ghost: true, extra: false };
let set: (next: Partial<State>) => void = () => {};
const presses: string[] = [];
const ended: Landed[] = [];
let transitions = 0;
const native = document.startViewTransition?.bind(document);
document.startViewTransition = ((...args: Parameters<typeof document.startViewTransition>) => {
  transitions++;
  return native!(...args);
}) as typeof document.startViewTransition;

const at = (left: number, top: number, width: number, height: number) =>
  ({ position: "absolute", left, top, width, height }) as const;
const paint = (canvas: HTMLCanvasElement | null) => {
  const context = canvas?.getContext("2d");
  if (!context) return;
  context.fillStyle = "rgb(0, 160, 0)";
  context.fillRect(0, 0, 100, 100);
};

function Page() {
  const [state, setState] = useState(START);
  set = (next) => setState((prior) => ({ ...prior, ...next }));
  return (
    <div style={{ position: "relative", width: 1000, height: 800, background: "white" }}>
      <div
        {...piece("box")}
        style={{ ...at(state.right ? 600 : 0, 0, 200, 100), background: "red" }}
      >
        <button style={{ width: "100%", height: "100%" }} onClick={() => presses.push("box")}>
          Box
        </button>
      </div>
      <button style={at(0, 400, 160, 60)} onClick={() => presses.push("outside")}>
        Outside
      </button>
      <div {...piece("card")} style={{ ...at(320, 200, 120, 40), background: "#ccc" }} />
      {state.open && (
        <div
          {...piece("sheet", { travel: "reveal", home: "card" })}
          style={{ ...at(300, 150, 400, 300), background: "blue" }}
        >
          {/* Near the card it rises from, and in the far corner it reaches last; wrapped as a
              pane's content is, in a box that draws nothing (display: contents). */}
          <div style={{ display: "contents" }}>
            <button style={at(140, 100, 80, 40)} onClick={() => presses.push("sheet")}>
              Near
            </button>
            <button style={at(370, 270, 20, 20)} onClick={() => presses.push("sheet-far")}>
              Far
            </button>
          </div>
        </div>
      )}
      <div
        {...piece("ghost", { travel: "fade", hidden: !state.ghost })}
        style={at(700, 500, 100, 100)}
      >
        <canvas ref={paint} width={100} height={100} />
      </div>
      {state.extra && (
        <div
          {...piece("extra", { travel: "fade" })}
          style={{ ...at(300, 600, 50, 50), background: "black" }}
        />
      )}
    </div>
  );
}

const rect = (id: string) => {
  const box = document.querySelector(`[data-piece="${id}"]`)!.getBoundingClientRect();
  return { x: box.left, y: box.top, w: box.width, h: box.height };
};
const S = {
  presses,
  ended,
  transitions: () => transitions,
  reset: () => {
    for (const animation of document.getAnimations()) animation.cancel();
    flushSync(() => set(START));
    presses.length = ended.length = 0;
  },
  /** Every move in the fixture plays over `ms`. */
  pace: (ms: number) => document.documentElement.style.setProperty("--move-open", `${ms}ms`),
  move: (next: Partial<State>) => void move("open", () => set(next)).then((end) => ended.push(end)),
  /** A change that commits a task after the press, as a navigation does, and lands in that
   *  commit's microtask checkpoint; it reads the box one task after that commit. */
  later: (next: Partial<State>, kind: "landed" | "stayed" = "landed") =>
    new Promise<{ x: number; animations: number }>((read) => {
      void move("open", () => {
        const landing = new Promise<{ kind: typeof kind }>((land) =>
          setTimeout(() => {
            flushSync(() => kind === "landed" && set(next));
            land({ kind });
          }),
        );
        void landing.then(() =>
          setTimeout(() => read({ x: rect("box").x, animations: moving().length })),
        );
        return landing;
      }).then((end) => ended.push(end));
    }),
  rect,
  /** Where a piece is drawn: its box as transformed now, less its clip. */
  drawn: (id: string) => {
    const el = document.querySelector<HTMLElement>(`[data-piece="${id}"]`)!;
    const { x, y, w, h } = rect(id);
    const scale = w / el.offsetWidth;
    const inset = /inset\(([^)]*)\)/.exec(getComputedStyle(el).clipPath)?.[1]?.split(/\s+/) ?? [];
    const [t = 0, r = t, b = t, l = r] = inset.map((part) => parseFloat(part) * scale);
    return { x: x + l, y: y + t, w: w - l - r, h: h - t - b };
  },
  /** The running flights: each piece's animated properties. */
  flights: () => moving().map((animation) => properties(animation)),
  ghost: () => {
    const el = document.querySelector<HTMLElement>('[data-piece="ghost"]')!;
    return {
      copies: document.querySelectorAll('[data-piece="ghost"], canvas').length,
      visibility: getComputedStyle(el).visibility,
      drawn: el.checkVisibility({ visibilityProperty: true, opacityProperty: true }),
    };
  },
  /** One pixel of a screenshot (base64 PNG), as the compositor drew it. */
  sample: async (png: string, x: number, y: number) => {
    const bytes = Uint8Array.from(atob(png), (char) => char.charCodeAt(0));
    const bitmap = await createImageBitmap(new Blob([bytes], { type: "image/png" }));
    const canvas = new OffscreenCanvas(bitmap.width, bitmap.height);
    const context = canvas.getContext("2d")!;
    context.drawImage(bitmap, 0, 0);
    return [...context.getImageData(x, y, 1, 1).data];
  },
};
const moving = () => document.getAnimations().filter((animation) => animation.id === "pe-move");
const properties = (animation: Animation) => {
  const effect = animation.effect as KeyframeEffect;
  const target = effect.target as HTMLElement;
  return {
    piece: target.closest<HTMLElement>("[data-piece]")?.dataset.piece ?? "",
    duration: Number(effect.getTiming().duration),
    properties: [
      ...new Set(
        effect
          .getKeyframes()
          .flatMap((frame) =>
            Object.keys(frame).filter(
              (key) => !["offset", "computedOffset", "easing", "composite"].includes(key),
            ),
          ),
      ),
    ],
  };
};
Object.assign(window, { S });
createRoot(document.getElementById("root")!).render(<Page />);
