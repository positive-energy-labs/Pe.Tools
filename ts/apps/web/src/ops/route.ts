import * as contracts from "./contract.ts";
import { handle } from "@pe/agent-contracts/handle";
import { read, localField, subjectSchema, hostRead } from "@pe/agent-contracts/route";
import { z } from "zod";
import { route, oneName } from "@pe/web-kernel/route";
import { scrollBody } from "@pe/web-kernel/route/body";

/** The op is the subject (keyKind `name`, tuple `[op key]`); the receipt in view is route-owned query. */
const fields = {
  op: localField(subjectSchema(1), { kind: "ids", ids: [] }, "subject"),
};
const query = { actionId: localField(z.string(), "", "query") };
const loaded = read(hostRead(contracts.workspace), (page: { actionId: string }) => ({
  actionId: page.actionId,
}));
/**
 * Declaration only (the host registry, the address table and Pea's directory read it). The surface
 * is the plain file route `routes/ops.tsx`; nothing mounts this through the Route Kernel.
 */
export const module = route({
  key: "ops",
  name: "Ops",
  // This admin console is person-only; Pea runs operations through pe_do.
  agent: false,
  needs: "host",
  optionalTarget: "session",
  focus: null,
  host: "./host.ts",
  directory: {
    label: "Host API",
    exposure: "Preview",
    group: "Explore / maintain",
    icon: "Terminal",
    runtimeNeed: "Host; Revit depends on the operation",
    summary: "Inspect catalog operations and original action receipts",
    aliases: ["host", "api", "operations", "playground"],
    listed: true,
    satellites: [],
    surfaces: { web: "full", pwa: "full", tray: false },
  },
  fields,
  query,
  subject: {
    field: "op",
    noun: "operation",
    multiple: false,
    pane: "main",
    read: loaded,
    options: (data) =>
      (data?.catalog?.operations ?? []).map((entry) => ({
        id: oneName(entry.key).ids[0]!,
        label: entry.displayName ?? entry.key,
      })),
  },
  core: loaded,
  panes: {
    main: {
      title: "Ops",
      purpose: "Inspect requests, read results and control original receipts",
      body: "scroll",
      draw: () => scrollBody(null),
      verbs: ["run", "action.read", "action.cancel"],
    },
  },
  verbs: {
    // Every verb takes what only the pane holds: the request form, or the receipt in view.
    run: { handle: handle("ops.read"), label: "Run read" },
    "action.read": { handle: handle("action.read"), label: "Read receipt" },
    "action.cancel": { handle: handle("action.cancel"), label: "Cancel action" },
  },
});
