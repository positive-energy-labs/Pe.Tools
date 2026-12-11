import { createFileRoute } from "@tanstack/react-router";
import { lazy, type ReactNode } from "react";
import type { ReadingState } from "@pe/host-contracts/agent";
import { routeManifest } from "@pe/host-contracts/agent/route-manifest";
import { ductLossArgs, result } from "@pe/ducts-contract/duct-loss-read";
import type { DuctLossContext } from "@pe/ducts-web/duct-loss/panes";
import { Pane, Split } from "@pe/ui/pane";
import { useHostValue } from "#/route/host-value";
import { WorkRoute, type WorkSurface, type WorkView } from "#/work/work-route";

const panes = () => import("@pe/ducts-web/duct-loss/panes");
const Wheel = lazy(() => panes().then((m) => ({ default: m.WheelBody })));
const Inputs = lazy(() => panes().then((m) => ({ default: m.InputsBody })));
const Charts = lazy(() => panes().then((m) => ({ default: m.ChartsBody })));
/** Each pane's title and purpose from the Route Manifest: its region of the Foldout manual. */
const words = routeManifest.find((r) => r.key === "duct-loss")!.panes;

/** /duct-loss?shape=&a=&b=&cfm=&length=&roughness=&density=&face=: the duct friction calculator. */
export const Route = createFileRoute("/duct-loss")({
  component: () => <WorkRoute route="duct-loss" screen={useDuctLoss} />,
});

function useDuctLoss(s: WorkSurface<"duct-loss">): WorkView {
  const { page, patch } = s.place;
  const set = (change: Parameters<typeof patch>[0]) => void patch(change);
  const reading = useHostValue(result, ductLossArgs.parse(page));
  const value: ReadingState<NonNullable<typeof reading.value>> =
    reading.value === undefined
      ? reading.error
        ? { state: "refused", reason: reading.error }
        : { state: "reading" }
      : reading.error
        ? { state: "stale", value: reading.value, reason: reading.error }
        : { state: reading.loading ? "refreshing" : "ready", value: reading.value };
  const ctx: DuctLossContext = { page: { read: () => page, pose: set, query: set }, value };
  const held = reading.value !== undefined;
  const pane = (id: "wheel" | "inputs" | "charts", body: ReactNode) => (
    <Pane id={id} title={words[id]?.title} help={words[id]?.purpose} busy={reading.loading}>
      {body}
    </Pane>
  );
  return {
    status: {
      says: reading.error
        ? held
          ? "Some information for Duct Loss may be out of date."
          : "Duct Loss couldn’t load the information it needs."
        : reading.loading
          ? held
            ? "Duct Loss is waiting for updated results."
            : "Loading Duct Loss…"
          : null,
      blocked: !!reading.error,
      detail: reading.error,
      readiness: reading.error ? "blocked" : reading.loading ? "pending" : "ready",
    },
    panes: (
      <Split
        id="duct-loss-root"
        axis="row"
        sized={{ side: "end", px: 320 }}
        endSide={{ floor: 260 }}
        start={
          <Split
            id="duct-loss-main"
            axis="column"
            sized={{ side: "end", px: 360 }}
            startSide={{ floor: 200 }}
            endSide={{ floor: 220 }}
            start={pane("wheel", <Wheel ctx={ctx} />)}
            end={pane("charts", <Charts ctx={ctx} />)}
          />
        }
        end={pane("inputs", <Inputs ctx={ctx} />)}
      />
    ),
  };
}
