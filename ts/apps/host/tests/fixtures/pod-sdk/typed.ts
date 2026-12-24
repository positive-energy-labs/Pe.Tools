import { connectBrowser, listBrowsers } from "@pe/browser";
import { toCapture } from "@pe/ducts-domain";
import { hostClient } from "@pe/mcps/host-client";

const shape: { kind: string } = { kind: [typeof listBrowsers, typeof toCapture].join() };
console.log(JSON.stringify(shape));

export async function never() {
  const session = await connectBrowser("x");
  const page = await session.page({ targetId: "t" });
  // @ts-expect-error url must be a string
  await page.send("Page.navigate", { url: 42 });
  const host = await hostClient();
  // @ts-expect-error from is required
  await host.call("activity.observe", { body: { rows: [] } });
  // @ts-expect-error no such route
  await host.call("activity.nope", {});
  // @ts-expect-error not part of the ducts domain
  toCapture.nope();
}
