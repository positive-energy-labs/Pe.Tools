import { testAdmission, withTestHistory } from "#/shell/route-address.test-support";
import { contract } from "@pe/agent-contracts/handle";
import { expect, test, vi } from "vite-plus/test";
import { z } from "zod";
import { field, hostRead } from "@pe/agent-contracts/route";
import { when, route, scrollBody } from "@pe/web-kernel/route";
import { mountTypedRoute } from "../shell/typed-mount";
import { workFingerprintSchema } from "@pe/agent-contracts";
import { module as ducts } from "@pe/duct-systems-web/route";
import { module as chat } from "../chat/route";
import { module as pods } from "../pods/route";
import { module as settings } from "../settings/route";

const fields = { stage: field(z.enum(["closed", "open"]), "closed", "stage", "push") };
function typeWitness() {
  // @ts-expect-error the value must belong to this field's enum
  when(fields, "stage", "nope");
  // @ts-expect-error the field must exist
  when(fields, "missing", "open");
}
void typeWitness;

test("wire publishes pane gates and stage roles without a route tree", () => {
  for (const route of [ducts, chat, pods, settings])
    expect(route.data).not.toHaveProperty("layout");
  expect(chat.data.panes.threads?.width).toBe(300);
  expect(pods.data.panes.members?.width).toBe(300);
  expect(settings.data.panes.sheet?.width).toBe(320);
  expect(Object.keys(ducts.data.panes).filter((id) => ducts.data.panes[id]?.when)).toEqual([
    "e-sidebar",
    "e-rules",
  ]);
  expect(ducts.data.fields.stage?.role).toBe("stage");
  for (const key of ["stages", "stageOrder", "predicates"])
    expect(ducts.data).not.toHaveProperty(key);
});

test("closed gates acquire no pane read; closing releases it and shared reads survive", async () => {
  const read = (key: string) => ({
    ...hostRead(contract(key, { input: z.object({}), data: z.unknown(), uses: [] })),
    args: () => ({}),
  });
  const detail = read("gate.detail"),
    shared = read("gate.shared");
  const pane = (read: typeof detail) => ({
    title: "Witness",
    purpose: "Read demand",
    read,
    body: "scroll" as const,
    draw: () => scrollBody(null),
  });
  const declaration = route({
    key: "gate-witness",
    name: "Gates",
    needs: "host",
    directory: ducts.data.directory,
    fields,
    panes: {
      always: pane(shared),
      detail: { ...pane(detail), when: when(fields, "stage", "open") },
      duplicate: { ...pane(shared), when: when(fields, "stage", "open") },
    },
  });
  const stopped = vi.fn(),
    sharedStopped = vi.fn();
  const open = vi.fn(() => stopped),
    sharedOpen = vi.fn(() => sharedStopped);
  const mount = mountTypedRoute(
    declaration,
    {
      admission: testAdmission,
      address: withTestHistory(),
      fixture: null,
      target: { kind: "host" },
      work: { address: null, open: null },
      custody: { current: () => true },
    },
    workFingerprintSchema.parse(`builtin-closure:${"a".repeat(64)}`),
    {
      sources: {
        "gate.detail": { kind: "use", open },
        "gate.shared": { kind: "use", open: sharedOpen },
      },
    },
  );
  try {
    expect(open).not.toHaveBeenCalled();
    expect(sharedOpen).toHaveBeenCalledOnce();
    mount.page.pose({ stage: "open" });
    expect(open).toHaveBeenCalledOnce();
    await Promise.resolve();
    mount.page.pose({ stage: "closed" });
    expect(stopped).toHaveBeenCalledOnce();
    expect(sharedStopped).not.toHaveBeenCalled();
    mount.page.pose({ stage: "open" });
    expect(open).toHaveBeenCalledTimes(2);
  } finally {
    mount.dispose();
  }
});
