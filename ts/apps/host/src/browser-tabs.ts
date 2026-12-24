import { connectBrowser, listBrowsers, type BrowserSession } from "@pe/browser";
import type { CoreDb } from "@pe/host-core";
import { peDbSchema, type PeDb } from "@pe/host-internal/sqlite";
import { and, desc, eq, lte, sql } from "drizzle-orm";
import { z } from "zod";

const { kv } = peDbSchema;
const ns = "private_browser";
const seenNs = "private_browser_seen";
const tabRows = eq(kv.ns, ns);
const stamp = z.int().positive().max(8_640_000_000_000_000);
const span = z.strictObject({
  tab: z.string().min(1).max(128),
  url: z.string().min(1).max(1024),
  title: z.string().max(512),
  meet: z
    .strictObject({
      presenting: z.boolean(),
      micMuted: z.boolean().nullable(),
      cameraMuted: z.boolean().nullable(),
    })
    .nullable(),
  at: stamp,
  through: stamp.nullable(),
});
type Span = z.infer<typeof span>;
type Tab = Pick<Span, "tab" | "url" | "title" | "meet">;

function meetState() {
  const share = document.querySelector('[jsname="hNGZQc"]');
  if (!share) return null;
  const muted = (name: string) => {
    const value = document.querySelector(`[jsname="${name}"]`)?.getAttribute("data-is-muted");
    return value === "true" ? true : value === "false" ? false : null;
  };
  return {
    presenting: share.getAttribute("aria-haspopup") === "menu",
    micMuted: muted("hw0c9"),
    cameraMuted: muted("psRWwc"),
  };
}
const keyOf = (seq: number) => String(seq).padStart(16, "0");

const readSeen = (db: CoreDb) => {
  const row = db
    .select({ value: kv.value })
    .from(kv)
    .where(and(eq(kv.ns, seenNs), eq(kv.key, "at")))
    .get();
  const at = Number(row?.value);
  return Number.isSafeInteger(at) && at > 0 ? at : undefined;
};

export class BrowserTabs {
  #open = new Map<string, { key: string; row: Span }>();
  #beat = 0;

  constructor(
    private readonly db: PeDb,
    private readonly limit = 50_000,
  ) {
    db.transaction("browser.resume", (tx) => {
      const seen = readSeen(tx);
      if (seen)
        tx.update(kv)
          .set({ value: sql`json_set(${kv.value}, '$.through', ${seen})` })
          .where(and(tabRows, sql`json_extract(${kv.value}, '$.through') is null`))
          .run();
    });
  }

  get tracking() {
    return this.#open.size > 0;
  }

  observe(now: number, tabs: readonly Tab[]) {
    const changed =
      tabs.length !== this.#open.size ||
      tabs.some(({ tab, url, title, meet }) => {
        const last = this.#open.get(tab)?.row;
        return (
          last?.url !== url ||
          last.title !== title ||
          JSON.stringify(last.meet) !== JSON.stringify(meet)
        );
      });
    if (!changed && now - this.#beat < 30_000) return;
    this.#beat = now;
    this.db.transaction("browser.sample", (tx) => {
      const close = (tab: string) => {
        const last = this.#open.get(tab);
        if (!last) return;
        this.#open.delete(tab);
        tx.update(kv)
          .set({ value: JSON.stringify({ ...last.row, through: now }) })
          .where(and(tabRows, eq(kv.key, last.key)))
          .run();
      };
      const present = new Set(tabs.map(({ tab }) => tab));
      for (const tab of this.#open.keys()) if (!present.has(tab)) close(tab);
      for (const { tab, url, title, meet } of tabs) {
        const last = this.#open.get(tab)?.row;
        if (
          last?.url === url &&
          last.title === title &&
          JSON.stringify(last.meet) === JSON.stringify(meet)
        )
          continue;
        close(tab);
        const row: Span = { tab, url, title, meet, at: now, through: null };
        const top = tx
          .select({ key: kv.key })
          .from(kv)
          .where(tabRows)
          .orderBy(desc(kv.key))
          .limit(1)
          .get();
        const seq = Number(top?.key ?? 0) + 1;
        const key = keyOf(seq);
        tx.insert(kv)
          .values({ ns, key, value: JSON.stringify(row) })
          .run();
        if (seq > this.limit) {
          const oldest = keyOf(seq - this.limit);
          tx.delete(kv)
            .where(and(tabRows, lte(kv.key, oldest)))
            .run();
          for (const [open, held] of this.#open) if (held.key <= oldest) this.#open.delete(open);
        }
        this.#open.set(tab, { key, row });
      }
      const value = String(now);
      tx.insert(kv)
        .values({ ns: seenNs, key: "at", value })
        .onConflictDoUpdate({ target: [kv.ns, kv.key], set: { value } })
        .run();
    });
  }
}

export function readBrowserTabs(db: CoreDb, fromMs: number, toMs: number, asOfMs = toMs) {
  const seen = readSeen(db);
  if (!seen) return [];
  return db
    .select({ key: kv.key, value: kv.value })
    .from(kv)
    .where(
      and(
        tabRows,
        sql`json_valid(${kv.value}) and json_extract(${kv.value}, '$.at') < ${toMs} and
        coalesce(json_extract(${kv.value}, '$.through'), ${seen}) >= ${fromMs}`,
      ),
    )
    .orderBy(kv.key)
    .all()
    .flatMap(({ key, value }) => {
      try {
        const { tab, url, title, meet, at, through } = span.parse(JSON.parse(value));
        return [
          {
            source: "browser" as const,
            at,
            id: key,
            through: Math.max(at, through ?? (asOfMs - seen <= 60_000 ? asOfMs : seen)),
            end: through === null ? ("unknown" as const) : ("ended" as const),
            tab,
            url,
            title,
            meet,
          },
        ];
      } catch {
        return [];
      }
    });
}

const meeting = /^https:\/\/meet\.google\.com\/[a-z]{3}-[a-z]{4}-[a-z]{3}(?:$|#)/;

export function shownBrowserTabs(
  tabs: ReturnType<typeof readBrowserTabs>,
  foreground: readonly { at: number; through: number; title: string }[],
) {
  return tabs.filter(
    (tab) =>
      meeting.test(tab.url) ||
      (tab.title !== "" &&
        foreground.some(
          (window) =>
            window.at <= tab.through &&
            window.through >= tab.at &&
            (window.title === tab.title ||
              window.title.startsWith(`${tab.title} - `) ||
              window.title.startsWith(`${tab.title} and `)),
        )),
  );
}

export function sampleBrowserTabs(tabs: BrowserTabs, everyMs = 5_000) {
  let session: BrowserSession | undefined;
  let busy = false;
  let lookedAt = 0;
  const timer = setInterval(() => {
    if (busy) return;
    busy = true;
    void (async () => {
      if (session?.disconnected.aborted) session = undefined;
      if (!session && Date.now() - lookedAt >= 30_000) {
        lookedAt = Date.now();
        const info = (await listBrowsers()).find(
          (each) => each.viaRelay && each.custody === "attached" && each.profile,
        );
        session = info && (await connectBrowser(info.id));
      }
      if (!session) {
        if (tabs.tracking) tabs.observe(Date.now(), []);
        return;
      }
      const live = session;
      const open = (await live.targets()).flatMap(({ id, type, url, title }) => {
        if (type !== "page" || !URL.canParse(url)) return [];
        const { protocol, origin, pathname, hash } = new URL(url);
        if (protocol !== "https:" && protocol !== "http:") return [];
        return [
          {
            tab: id,
            url: `${origin}${pathname}${/^#[\w\-/.]*$/.test(hash) ? hash : ""}`.slice(0, 1024),
            title: title.slice(0, 512),
          },
        ];
      });
      const seen = await Promise.all(
        open.map(async (tab) => {
          if (!meeting.test(tab.url)) return { ...tab, meet: null };
          try {
            const page = await live.page({ targetId: tab.tab });
            try {
              return { ...tab, meet: await page.evaluate(meetState) };
            } finally {
              await page.release();
            }
          } catch {
            return { ...tab, meet: null };
          }
        }),
      );
      tabs.observe(Date.now(), seen);
    })()
      .catch(async () => {
        await session?.disconnect().catch(() => undefined);
        session = undefined;
        lookedAt = 0;
      })
      .finally(() => {
        busy = false;
      });
  }, everyMs);
  timer.unref();
  return async () => {
    clearInterval(timer);
    await session?.disconnect().catch(() => undefined);
  };
}
