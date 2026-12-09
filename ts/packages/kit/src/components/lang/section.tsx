import { useEffect, useRef, useState, type ReactNode } from "react";
import { Rail } from "./rail";

import "./lang.css";

/** Retain visited sections, but never mount off-screen work or run it before a paint. */
export function Deferred({ children }: { children: ReactNode }) {
  const ref = useRef<HTMLDivElement>(null);
  const [ready, setReady] = useState(false);
  useEffect(() => {
    let frame = 0;
    const observer = new IntersectionObserver(
      (entries) => {
        if (!entries.some((entry) => entry.isIntersecting)) return;
        observer.disconnect();
        frame = requestAnimationFrame(() => {
          frame = requestAnimationFrame(() => setReady(true));
        });
      },
      { rootMargin: "200px" },
    );
    if (ref.current) observer.observe(ref.current);
    return () => {
      observer.disconnect();
      cancelAnimationFrame(frame);
    };
  }, []);
  return (
    <div
      ref={ref}
      data-deferred={ready}
      className="min-w-0 [contain-intrinsic-size:auto_24rem] [content-visibility:auto] data-[deferred=false]:min-h-96"
    >
      {ready && children}
    </div>
  );
}

export function Section({
  label,
  help,
  aside,
  children,
}: {
  label: string;
  help?: ReactNode;
  aside?: ReactNode;
  children: ReactNode;
}) {
  return (
    <section className="min-w-0">
      <Rail
        lead={
          <>
            <h2 className="m-0 t-small t-upper">{label}</h2>
            {help}
          </>
        }
        trail={
          aside != null ? (
            <div className="ml-auto flex items-center gap-1.5">{aside}</div>
          ) : undefined
        }
      />
      {children}
    </section>
  );
}

export function Provenance({ children }: { children: ReactNode }) {
  return <p className="mt-1.5 mb-0 t-small face-mono tracking-[0.02em] text-ink-2">{children}</p>;
}

export * from "./accordion";
