/** Surface → Pane, the work owners, the fault slot and the body furniture (SPEC B14–B31 as amended). */
import {
  Component,
  Suspense,
  createContext,
  use,
  useEffect,
  useState,
  type ReactNode,
} from "react";
import { Scroll } from "../list/index.tsx";
import { Rail } from "./rail.tsx";
import type { Ground } from "./split.tsx";

/** Registers one piece of busy work with the nearest owner (Pane, else Surface) and returns its release.
 *  Above the outermost owner there is none: the root draws nothing (B21). */
export const Busy = createContext<(what: string) => () => void>(() => () => {});

export function useBusy(active: boolean, what = "work") {
  const add = use(Busy);
  useEffect(() => (active ? add(what) : undefined), [active, add, what]);
}

/** An owner's `data-working` names what is working; CSS draws the sweep for the outermost only (B21). */
function useOwner(busy = false) {
  const [work, setWork] = useState<string[]>([]);
  const [add] = useState(() => (what: string) => {
    setWork((w) => [...w, what]);
    return () => setWork((w) => w.toSpliced(w.indexOf(what), 1));
  });
  const names = busy ? [...work, "busy"] : work;
  return [{ "data-working": names.join(" ") || undefined, "aria-busy": !!names[0] }, add] as const;
}

export const FaultReport = createContext<(error: unknown, pane: string) => void>(() => {});

type FaultProps = { pane: string; report(error: unknown, pane: string): void; children: ReactNode };
/** A body that throws shows its reason and a retry in the pane's own slot, wearing caution (B23). */
class Fault extends Component<FaultProps, { error?: Error }> {
  state: { error?: Error } = {};
  static getDerivedStateFromError = (error: unknown) => ({ error: Object(error) });
  componentDidCatch = (error: unknown) => this.props.report(error, this.props.pane);
  render() {
    if (!this.state.error) return this.props.children;
    return (
      <p data-tone="caution" role="alert" className="p-gutter">
        {this.state.error.message ?? String(this.state.error)}{" "}
        <button onClick={() => this.setState({ error: undefined })}>Retry</button>
      </p>
    );
  }
}

/** The route viewport: the recessed ground the gutters show, and a work owner. */
export function Surface({ children }: { children: ReactNode }) {
  const [attrs, add] = useOwner();
  return (
    <div data-ground="recess" {...attrs} className="relative flex min-h-0 min-w-0 flex-1 flex-col">
      <Busy value={add}>{children}</Busy>
    </div>
  );
}

/** A lazy chunk's fallback: busy on its owner while it loads (a chunk outside a pane passes `what`). */
export function Loading({ what = "loading" }) {
  useBusy(true, what);
  return null;
}

type PaneProps = {
  head?: false;
  actions?: ReactNode;
  body?: "inset" | "flush";
  scroll?: "auto" | "clip";
  ground?: Ground;
  busy?: boolean;
  children: ReactNode;
} & Partial<Record<"id" | "title" | "help", string>>;

/** A sheet with one rail and one body: a work owner, a suspense boundary and a fault boundary.
 *  Its `id` and `help` make it a region of the Foldout manual (teach reads `data-teach`). */
export function Pane(p: PaneProps) {
  const [attrs, add] = useOwner(p.busy);
  const body = `min-h-0 flex-1 ${p.body === "flush" ? "" : "p-gutter"}`;
  return (
    <section
      data-ground={p.ground ?? "page"}
      {...{ "aria-label": p.title, "data-teach": p.id, "aria-description": p.help }}
      {...attrs}
      className="pe-pane relative flex min-h-0 min-w-0 flex-1 flex-col"
    >
      {p.head !== false && (
        <Rail
          {...{ head: p.title, help: p.help }}
          className="h-(--rail-h) border-b border-line px-gutter"
        >
          {p.actions}
        </Rail>
      )}
      <Busy value={add}>
        <Fault key={p.id} pane={p.id ?? p.title ?? ""} report={use(FaultReport)}>
          <Suspense fallback={<Loading />}>
            {p.scroll === "clip" ? (
              <div className={`${body} flex flex-col overflow-clip`}>{p.children}</div>
            ) : (
              <Scroll className={body}>{p.children}</Scroll>
            )}
          </Suspense>
        </Fault>
      </Busy>
    </section>
  );
}

/** A large interactive chunk on the artifact plane; ground draws its hairline (B28). */
export const ArtifactFrame = (p: { label?: string; head?: ReactNode; children: ReactNode }) => (
  <figure data-ground="artifact" className="flex min-h-0 min-w-0 flex-1 flex-col">
    {(p.label || p.head) && (
      <Rail as="figcaption" head={p.label} className="h-(--rail-h) px-gutter">
        {p.head}
      </Rail>
    )}
    {p.children}
  </figure>
);

/** A labelled group with facts aside (B29 without its fold, struck). */
export const Section = (p: { label: ReactNode; aside?: ReactNode; children: ReactNode }) => (
  <section>
    <Rail as="header" head={p.label} className="caps h-row text-ink-2">
      {p.aside}
    </Rail>
    {p.children}
  </section>
);

/** Where the numbers came from: one quiet line apart from the facts (B31). */
export const Provenance = ({ children }: { children: ReactNode }) => (
  <p className="text-small text-ink-2">{children}</p>
);
