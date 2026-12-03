import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test, vi } from "vite-plus/test";
import { createPagesHandler } from "../src/pages-route.ts";
import { stateFixture } from "../../../tests/isolated-home/storage.ts";
import { asCaller, human } from "./callers.ts";
import { settle } from "./effect-test.ts";

// The verifier's repro (2026-12-02): a frame report named a private model path as its Page, and the
// host log wrote it out whole. A report names its Page by canonical key, or it is refused unlogged.
test("a Page report that names a path is refused, and nothing of it reaches the log", async () => {
  const root = await mkdtemp(join(tmpdir(), "pe-page-seen-"));
  const lines: string[] = [];
  const methods = ["log", "info", "warn", "error", "debug"] as const;
  for (const method of methods)
    vi.spyOn(console, method).mockImplementation((...args: unknown[]) => {
      lines.push(
        args.map((arg) => (typeof arg === "string" ? arg : JSON.stringify(arg))).join(" "),
      );
    });
  try {
    const handler = asCaller(
      human,
      createPagesHandler(
        [],
        join(root, "Pods"),
        {
          sessions: async () => [],
          forward: async () => {
            throw new Error("Unexpected forwarding of a Page report");
          },
          writeDiagnostic: settle,
        },
        undefined,
        stateFixture(join(root, "state")),
      ),
    );
    const report = (page: string) =>
      handler(
        new Request("http://host/pe/pages/seen", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ page, surface: "web", stage: "opened" }),
        }),
      );
    const secret = "Clients/Acme-Hospital/Plans.rvt";
    for (const page of [`page:C:/${secret}`, `page:@pages/../../${secret}`, `page:@pages/a b`]) {
      const refused = await report(page);
      expect(refused.status).toBe(400);
      const body = await refused.text();
      expect(body).toContain("page is not canonical");
      expect(body).not.toContain("Acme");
    }
    expect(lines.join("\n")).not.toContain("Acme");
    // The same logger does carry a canonical report, so the silence above is the refusal's.
    expect((await report("page:@pages/field-card")).status).toBe(200);
    expect((await report("page:@hvac/pages/duct-sizer")).status).toBe(200);
    expect(lines.join("\n")).toContain("page:@pages/field-card");
    expect(lines.join("\n")).toContain("page:@hvac/pages/duct-sizer");
  } finally {
    vi.restoreAllMocks();
    await rm(root, { recursive: true, force: true });
  }
});
