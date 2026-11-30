import { fixtureDocumentKey } from "../../../../../../packages/agent-contracts/tests/document-fixture.ts";
import { testAdmission, withTestHistory } from "#/shell/route-address.test-support";
import { expect, test, vi } from "vite-plus/test";
import { module as fans } from "../../../../../../products/fans/web/route.ts";
import { workFingerprintSchema } from "@pe/agent-contracts";
import { mountTypedRoute } from "../../../shell/typed-mount.ts";

test("a lazy fans fixture initializes its Value and Work without native reads", async () => {
  vi.stubGlobal("fetch", () => {
    throw Error("Fixture called the host");
  });
  const mount = mountTypedRoute(
    fans,
    {
      admission: testAdmission,
      fixture: "scene",
      target: { kind: "document", key: fixtureDocumentKey("fixture/clinic") },
      work: { address: null },
      address: withTestHistory(),
      custody: { current: () => true },
    },
    workFingerprintSchema.parse(`builtin-closure:${"a".repeat(64)}`),
  );
  try {
    await vi.waitFor(() => {
      expect(mount.value().state).toBe("ready");
      expect(mount.owner()?.ready).toBe(true);
    });
  } finally {
    mount.dispose();
    vi.unstubAllGlobals();
  }
});
