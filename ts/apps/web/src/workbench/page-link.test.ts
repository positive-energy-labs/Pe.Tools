import { expect, test, vi } from "vite-plus/test";
import { routeAddress } from "@pe/agent-contracts";
import { oneName } from "@pe/web-kernel/route/typed-route";
import { pageLink } from "./page-link";

test("Page links use the existing viewer only for this frontend or its exact runtime owner", () => {
  vi.stubEnv("PE_RUNTIME_ORIGIN", "http://127.0.0.1:60914");
  try {
    const front = "http://127.0.0.1:5175/pipe-systems?thread=kept";
    for (const origin of ["", "http://127.0.0.1:5175", "http://127.0.0.1:60914"]) {
      for (const slug of ["chadds-duct-readiness", "my-pod--report"]) {
        const link = pageLink(`${origin}/pages/${slug}/`, front);
        expect(link?.slug).toBe(slug);
        expect(
          routeAddress("page").read(Object.fromEntries(new URL(link!.href, front).searchParams)),
        ).toMatchObject({ page: { page: oneName(slug) }, carry: {} });
      }
    }
    expect(pageLink("/pages/report/?scope=all#airflow", front)?.page).toEqual({
      page: oneName("report"),
      query: { scope: "all" },
      fragment: "airflow",
    });
    // A Pea link names the Page's document: the Place opens on it, as any tool's target.
    const onChadds = pageLink("/pages/report/?target=chadds-key&scope=all", front)!;
    expect(onChadds.carry).toEqual({ target: "chadds-key" });
    expect(onChadds.page.query).toEqual({ scope: "all" });
    expect(
      routeAddress("page").read(Object.fromEntries(new URL(onChadds.href, front).searchParams)),
    ).toMatchObject({ page: { page: oneName("report") }, carry: { target: "chadds-key" } });
    for (const path of [
      "http://127.0.0.1:60915/pages/report/",
      "https://example.com/pages/report/",
      "http://human@127.0.0.1:60914/pages/report/",
      "/pages/report/act",
      "/pages/report/logo.png",
      "/pages/%2Freport/",
      "/pages/bad--pod--page/",
      "mailto:report@example.com",
    ])
      expect(pageLink(path, front), path).toBeNull();
  } finally {
    vi.unstubAllEnvs();
  }
});
