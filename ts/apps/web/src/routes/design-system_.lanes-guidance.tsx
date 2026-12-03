import { Link } from "#/route/address-link";
/** /design-system/lanes-guidance — Pea says why a chat cannot answer, with its fix, per sample. */
import {
  GUIDANCE_CASES,
  GuidanceSpecimen,
  type GuidanceCase,
} from "#/design-system/lanes-guidance";
import { ThemeToggle } from "@pe/kit/lang/theme-toggle";
import { createFileRoute } from "@tanstack/react-router";

const isCase = (value: unknown): value is GuidanceCase =>
  typeof value === "string" && Object.hasOwn(GUIDANCE_CASES, value);

export const Route = createFileRoute("/design-system_/lanes-guidance")({
  validateSearch: (search: Record<string, unknown>): { case?: GuidanceCase; width?: number } => ({
    case: isCase(search.case) ? search.case : undefined,
    // A narrow window shows only the desk for a design-system page, so the narrow pane is drawn
    // as a column of that width instead.
    width: typeof search.width === "number" ? search.width : undefined,
  }),
  component: LanesGuidanceRoute,
});

function LanesGuidanceRoute() {
  const search = Route.useSearch();
  const picked = search.case ?? "coworker";
  return (
    <div className="mx-auto flex min-h-0 w-full max-w-[1100px] flex-col gap-3 px-4 pt-3">
      <header className="flex flex-wrap items-center gap-x-3 gap-y-1">
        <span className="face-mono t-small text-ink-2">sample</span>
        {Object.keys(GUIDANCE_CASES)
          .filter(isCase)
          .map((name) => (
            <Link
              key={name}
              to="/design-system/lanes-guidance"
              search={{ case: name }}
              aria-current={name === picked ? "page" : undefined}
            >
              {name}
            </Link>
          ))}
        <ThemeToggle />
      </header>
      <p className="m-0 t-small text-ink-2">{GUIDANCE_CASES[picked].title}</p>
      <div data-specimen="" style={search.width ? { width: search.width } : undefined}>
        <GuidanceSpecimen key={picked} name={picked} />
      </div>
    </div>
  );
}
