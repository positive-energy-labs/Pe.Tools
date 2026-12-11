import { browserHasDocument } from "@pe/web-kernel/shell/browser-address";
import { Link } from "#/route/address-link";
import {
  createMemoryHistory,
  createRouter as createTanStackRouter,
  type ErrorComponentProps,
} from "@tanstack/react-router";
import { Button, Empty, OutcomeLine } from "@pe/ui/write";
import { routeTree } from "./routeTree.gen";
import { historyOf, searchCodec } from "./route/url";
import { restoreKnobsFromUrl } from "./knobs/knob-url";
import { feed } from "#/work/feed-client";
const appRouteTree = routeTree;
function NotFound() {
  return (
    <main className="grid min-h-screen place-items-center">
      <Link to="/">
        <Empty story="scope" exit="return home">
          this route does not exist
        </Empty>
      </Link>
    </main>
  );
}

function RouteError({ error, reset }: ErrorComponentProps) {
  return (
    <main className="grid min-h-screen place-items-center">
      <div>
        <OutcomeLine kind="error" text={`route failed: ${error.message}`} />
        <Button label="retry" nav="forward" onPress={reset} />
      </div>
    </main>
  );
}

export function getRouter() {
  if (import.meta.env.DEV && browserHasDocument()) restoreKnobsFromUrl();
  const router = createTanStackRouter({
    routeTree: appRouteTree,
    ...(!browserHasDocument() ? { history: createMemoryHistory({ initialEntries: ["/"] }) } : {}),
    scrollRestoration: true,
    defaultPreload: "intent",
    defaultPreloadStaleTime: 0,
    defaultNotFoundComponent: NotFound,
    defaultErrorComponent: RouteError,
    ...searchCodec,
  });
  if (browserHasDocument()) feed.bindAddress(historyOf(router));

  return router;
}

declare module "@tanstack/react-router" {
  interface Register {
    router: ReturnType<typeof getRouter>;
  }
}
