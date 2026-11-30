import { selectedAct } from "./bridge-fixture.ts";
import type { DocumentKey } from "@pe/agent-contracts";
import type { Catalogs } from "@pe/ducts-contract/duct-catalog";
import type { BridgeStateSnapshot } from "@pe/host-contracts/contracts";
import { actAs } from "./callers.ts";
import { afterEach, vi } from "vite-plus/test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { nativeFixture } from "./fans/fans-work-fixture.ts";

const closes: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  for (const close of closes.splice(0).reverse()) await close();
  vi.unstubAllEnvs();
});

export async function projectFixture(
  family: boolean,
  routes?: (root: string) => NonNullable<Parameters<typeof nativeFixture>[3]>["routes"],
  otherDocuments: BridgeStateSnapshot["openDocuments"] = [],
) {
  const root = await mkdtemp(join(tmpdir(), "pe-run-pointer-"));
  closes.push(() => rm(root, { recursive: true, force: true }));
  const firm = join(root, "04 PE Software Files", "Pe.Tools");
  const project = join(root, "Projects", "Example", "Pe.Tools");
  for (const [home, tier] of [
    [firm, "firm"],
    [project, "project"],
  ]) {
    await mkdir(home!, { recursive: true });
    await writeFile(join(home!, "pe-home.json"), JSON.stringify({ tier }));
  }
  vi.stubEnv("PE_TOOLS_SHARED_ROOT", firm);
  vi.stubEnv("PE_TOOLS_PRODUCT_HOME", join(root, "user"));
  const pod = join(project, "Pods", "project-only");
  await mkdir(pod, { recursive: true });
  await writeFile(join(pod, "pod.json"), JSON.stringify({ id: "project-only" }));
  const f = await nativeFixture("real", undefined, null, {
    routes: routes?.(root),
    state: {
      activeDocumentIsFamilyDocument: family,
      openDocuments: [
        {
          openId: "selected-open",
          key: selectedAct.key,
          title: "Pointer fixture",
          isActive: true,
          isFamilyDocument: family,
          address: null,
          projectHome: "Projects/Example",
        },
        ...otherDocuments,
      ],
    },
    native: (key) =>
      key === "family.capture"
        ? {
            observedAt: new Date().toISOString(),
            familyName: "Pointer family",
            modelJson: JSON.stringify({ family: { name: "Pointer family" } }),
            unmodeledCount: 0,
            coverage: {},
            issues: [],
            parameterUnits: {},
          }
        : key === "schedule.capture"
          ? { specJson: "{}" }
          : undefined,
  });
  closes.push(() => f.close());
  return { ...f, project, pod };
}

export async function readProjectCatalogs(
  fixture: Pick<Awaited<ReturnType<typeof nativeFixture>>, "api">,
  target: DocumentKey | null,
): Promise<{ tables: Catalogs; findings: string[] }> {
  const response = await actAs({ kind: "human", via: "local" }, () =>
    fixture.api.fetch(
      new Request("http://fixture/pe/reads/value", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          read: "ducts.catalogs",
          args: { target },
          subscription: `catalogs:${target ?? "unbound"}`,
          generation: 0,
        }),
      }),
    ),
  );
  if (!response.ok) throw Error(await response.text());
  return (await response.json()).value.data;
}
