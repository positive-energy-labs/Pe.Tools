import { workAttributes } from "@pe/kit/lang/pane";

/** The prerendered page: all the app draws before it hydrates. The startup watch
 *  (`startup-watch.ts`) reports into it when hydration never comes. */
export function LoadingContext({ name, says }: { name: string; says: string }) {
  return (
    <section
      data-startup=""
      aria-label={`${name} loading`}
      // A static owner: it renders before effects and in prerender, so it states its own work.
      {...workAttributes("page", [name])}
      className="flex min-h-dvh flex-col items-center justify-center gap-4 overflow-auto p-6 text-center"
    >
      {/* The pre-hydration watchdog owns only this shadow tree, never React's markup. */}
      <div data-startup-diagnostic="" className="contents" />
      <p role="status">{says}</p>
    </section>
  );
}
