import type { ReactNode } from "react";
import { workAttributes } from "@pe/kit/lang/work";
import { OutcomeDetails } from "@pe/kit/lang/outcome";

export function LoadingContext({
  name,
  says,
  error,
  busy = true,
  children,
}: {
  name: string;
  says: ReactNode;
  error?: string | null;
  busy?: boolean;
  children: ReactNode;
}) {
  return (
    <section
      data-startup=""
      aria-label={`${name} loading`}
      // A static owner: it renders before effects and in prerender, so it states its own work.
      {...workAttributes("page", busy && !error ? [name] : [])}
      className="flex flex-col gap-4 p-6 overflow-auto"
    >
      {/* The pre-hydration watchdog owns only this shadow tree, never React's markup. */}
      <div data-startup-diagnostic="" />
      <header className="flex flex-col gap-2">
        <h1 className="t-title">{name}</h1>
        <p role={error ? "alert" : "status"} data-tone={error ? "caution" : undefined}>
          {error ? "Tools can’t connect. Try connecting again." : says}
        </p>
        <OutcomeDetails detail={error} />
      </header>
      {children}
    </section>
  );
}
