import { expect, test } from "vite-plus/test";
import { HOST_CONTEXT_HEADER } from "@pe/host-contracts/contracts";
import { bootHost } from "./real-server.ts";

/*
 * The Page subject picker's roster (ADR 0062) is a real read through the read door: one whole host,
 * one real read. (Gate c80e644a found a picker read that fell through to the adapter's default.)
 */
test("page.roster reads the Pages and their needs through the read door", async () => {
  const host = await bootHost();
  try {
    const response = await fetch(`${host.base}/pe/reads/value`, {
      method: "POST",
      headers: { "content-type": "application/json", [HOST_CONTEXT_HEADER]: host.terminal },
      body: JSON.stringify({
        read: "page.roster",
        args: { target: { kind: "host" } },
        subscription: "page-roster",
        generation: 0,
      }),
    });
    const text = await response.text();
    expect(text).not.toContain("Host does not own");
    expect(response.status, text).toBe(200);
    const wire = JSON.parse(text);
    expect(wire.state, text).toBe("current");
    const { data } = wire.value;
    // `bootHost` serves one Page, `carriage`, which declares no need.
    expect(data.pages, text).toContainEqual(
      expect.objectContaining({ slug: "carriage", needs: "none" }),
    );
  } finally {
    await host.close();
  }
}, 60_000);
