// Temporary compile bridge (W1-reads-demand serialization rule): OwnerReads is Demand under its old
// import path, only for the callers W1-mutations-saveas and W1-view-broker hold (action-journal.ts,
// route-workspace.ts, pe-routes.ts workReads). Deleted in the W1-reads-demand final cutover.
export { Demand as OwnerReads, type DemandValue as OwnerValue } from "./demand.ts";
