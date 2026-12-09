import { createFileRoute } from "@tanstack/react-router";
import { lazy } from "react";
import type { ReadingState } from "@pe/host-contracts/agent";
import { ductLossArgs, result } from "@pe/ducts-contract/duct-loss-read";
import type { DuctLossContext } from "@pe/ducts-web/duct-loss/panes";
import { useHostValue } from "#/route/host-value";
import { DrawingBoundary, PlainRoute } from "#/route/plain-route";
import { useRouteFields } from "#/route/route-fields";

const panes = () => import("@pe/ducts-web/duct-loss/panes");
const Wheel = lazy(() => panes().then((m) => ({ default: m.WheelBody })));
const Inputs = lazy(() => panes().then((m) => ({ default: m.InputsBody })));
const Charts = lazy(() => panes().then((m) => ({ default: m.ChartsBody })));

/** /duct-loss?shape=&a=&b=&cfm=&length=&roughness=&density=&face=: the duct friction calculator. */
export const Route = createFileRoute("/duct-loss")({ component: DuctLoss });

function DuctLoss() {
  const { page, set } = useRouteFields("duct-loss");
  const reading = useHostValue(result, ductLossArgs.parse(page));
  const value: ReadingState<NonNullable<typeof reading.value>> =
    reading.value === undefined
      ? reading.error
        ? { state: "refused", reason: reading.error }
        : { state: "reading" }
      : reading.error
        ? { state: "stale", value: reading.value, reason: reading.error }
        : { state: reading.loading ? "refreshing" : "ready", value: reading.value };
  const ctx: DuctLossContext = {
    page: { read: () => page, pose: set, query: set },
    value,
  };
  const pane = (node: React.ReactNode) => ({
    busy: reading.loading,
    node: <DrawingBoundary>{node}</DrawingBoundary>,
  });
  return (
    <PlainRoute
      route="duct-loss"
      reading={reading}
      panes={{
        wheel: pane(<Wheel ctx={ctx} />),
        inputs: pane(<Inputs ctx={ctx} />),
        charts: pane(<Charts ctx={ctx} />),
      }}
    />
  );
}
