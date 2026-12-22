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

export const Busy = createContext<(what: string) => () => void>(() => () => {});

export function useBusy(active: boolean, what = "work") {
  const add = use(Busy);
  useEffect(() => (active ? add(what) : undefined), [active, add, what]);
}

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

export function Surface({ children }: { children: ReactNode }) {
  const [attrs, add] = useOwner();
  return (
    <div data-ground="recess" {...attrs} className="relative flex min-h-0 min-w-0 flex-1 flex-col">
      <Busy value={add}>{children}</Busy>
    </div>
  );
}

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

export const Section = (p: { label: ReactNode; aside?: ReactNode; children: ReactNode }) => (
  <section>
    <Rail as="header" head={p.label} className="caps h-row text-ink-2">
      {p.aside}
    </Rail>
    {p.children}
  </section>
);

export const Provenance = ({ children }: { children: ReactNode }) => (
  <p className="text-small text-ink-2">{children}</p>
);
