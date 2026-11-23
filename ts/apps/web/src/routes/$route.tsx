import { createFileRoute, notFound, useRouterState } from "@tanstack/react-router";
import type { RouteKey } from "@pe/agent-contracts";
import { useRouteActivity } from "@pe/web-kernel/route/activity";
import { leasedRouteAt } from "../shell/builtin-contributions";
import { routeFile } from "../shell/route-file";
import { TypedShell } from "../shell/typed-shell";

/**
 * Every one-segment builtin address (ADR 0035 rule 4): the web registry resolves `/<route>` to its
 * declaration. A dock route (Pea at `/pea`) renders nothing here; the dock draws it. Static files
 * (`design-system_.swatch`) outrank this segment, so satellites keep their own files.
 */
export const Route = createFileRoute("/$route")({
  ...routeFile<RouteKey>(),
  beforeLoad: ({ params }) => {
    if (!leasedRouteAt(`/${params.route}`)) throw notFound();
  },
  component: Builtin,
});

function Builtin() {
  const retained = useRouteActivity();
  const pathname = useRouterState({ select: ({ location }) => location.pathname });
  const row = leasedRouteAt(retained?.pathname ?? pathname);
  if (!row || row.dock) return null;
  // One component serves every address: the key remounts the shell when the route changes.
  return <TypedShell key={row.key} module={row.module} fingerprint={row.fingerprint} />;
}
