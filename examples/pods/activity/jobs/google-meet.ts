import { connectBrowser, listBrowsers } from "@pe/browser";
import { observe, type Row } from "./host.ts";

const from = "google-meet";
const call = /^https:\/\/meet\.google\.com\/[a-z]{3}-[a-z]{4}-[a-z]{3}(?:$|[?#])/;

function meetState() {
  const share = document.querySelector('[jsname="hNGZQc"]');
  if (!share) return null;
  const muted = (jsname: string) => {
    const value = document.querySelector(`[jsname="${jsname}"]`)?.getAttribute("data-is-muted");
    return value === "true" ? true : value === "false" ? false : null;
  };
  return {
    presenting: share.getAttribute("aria-haspopup") === "menu",
    micMuted: muted("hw0c9"),
    cameraMuted: muted("psRWwc"),
  };
}

const info = (await listBrowsers()).find(
  (each) => each.viaRelay && each.custody === "attached" && each.profile,
);
if (!info) process.exit(0);
const session = await connectBrowser(info.id);
const open = new Map<string, Row>();
let wrote = 0;
while (!session.disconnected.aborted) {
  const now = Date.now();
  const changed: Row[] = [];
  const live = new Set<string>();
  for (const { id, type, url, title } of await session.targets()) {
    if (type !== "page" || !call.test(url)) continue;
    const state = await session
      .page({ targetId: id })
      .then((page) => page.evaluate(meetState).finally(() => page.release()))
      .catch(() => null);
    if (!state) continue;
    live.add(id);
    const data = { url: url.split(/[?#]/)[0]!, ...state };
    const held = open.get(id);
    if (held && JSON.stringify(held.data) === JSON.stringify(data)) continue;
    if (held) changed.push({ ...held, through: now });
    const row = {
      id: `${id}/${now}`,
      at: now,
      through: null,
      kind: "call",
      title: title.replace(/^Meet - /, "").slice(0, 256),
      data,
    };
    open.set(id, row);
    changed.push(row);
  }
  for (const [id, held] of open)
    if (!live.has(id)) {
      changed.push({ ...held, through: now });
      open.delete(id);
    }
  if (changed.length || (open.size && now - wrote >= 20_000)) {
    await observe(from, changed, undefined, 60_000);
    wrote = now;
  }
  await new Promise((resolve) => setTimeout(resolve, 5_000));
}
await observe(
  from,
  [...open.values()].map((row) => ({ ...row, through: Date.now() })),
);
