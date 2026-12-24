import { shellActivity } from "@pe/host-contracts/agent";
import { closeSharedPeDb, sharedPeDb } from "@pe/host-internal/sqlite";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "vite-plus/test";
import { mkdtempSync } from "../../../tests/isolated-home/storage.ts";
import { BrowserTabs, readBrowserTabs, shownBrowserTabs } from "../src/browser-tabs.ts";

const t0 = 1_798_083_000_000;
const row = shellActivity.data.shape.rows.element;
const quiet = { presenting: false, micMuted: true, cameraMuted: false };
const docs = { tab: "A", url: "https://docs.example/d/1", title: "Load calc", meet: null };
const call = {
  tab: "B",
  url: "https://meet.google.com/abc-defg-hij",
  title: "Meet - Coordination",
  meet: quiet,
};
const news = { tab: "C", url: "https://news.example/", title: "News", meet: null };

test("tabs become spans that end on change, on close and when the Host stops", ({
  onTestFinished,
}) => {
  const path = join(mkdtempSync(join(tmpdir(), "pe-tabs-")), "pe.db");
  const db = sharedPeDb(path);
  onTestFinished(() => closeSharedPeDb(path));
  expect(readBrowserTabs(db.db, t0, t0 + 60_000)).toEqual([]);
  const tabs = new BrowserTabs(db);
  tabs.observe(t0, [docs, call, news]);
  tabs.observe(t0 + 5000, [docs, call, news]);
  tabs.observe(t0 + 10_000, [{ ...docs, title: "Load calc v2" }, call]);
  tabs.observe(t0 + 15_000, [
    { ...docs, title: "Load calc v2" },
    { ...call, meet: { ...quiet, presenting: true } },
  ]);
  tabs.observe(t0 + 50_000, [
    { ...docs, title: "Load calc v2" },
    { ...call, meet: { ...quiet, presenting: true } },
  ]);
  const live = (asOfMs: number) =>
    readBrowserTabs(db.db, t0, t0 + 600_000, asOfMs).map(({ through }) => through - t0);
  expect(live(t0 + 70_000)).toEqual([10_000, 15_000, 10_000, 70_000, 70_000]);
  expect(live(t0 + 300_000)).toEqual([10_000, 15_000, 10_000, 50_000, 50_000]);
  new BrowserTabs(db).observe(t0 + 60_000, []);
  const all = readBrowserTabs(db.db, t0, t0 + 120_000);
  for (const each of all) row.parse(each);
  expect(
    all.map(({ tab, title, at, through, end, meet }) => [
      tab,
      title,
      at - t0,
      through - t0,
      end,
      meet?.presenting ?? null,
    ]),
  ).toEqual([
    ["A", "Load calc", 0, 10_000, "ended", null],
    ["B", "Meet - Coordination", 0, 15_000, "ended", false],
    ["C", "News", 0, 10_000, "ended", null],
    ["A", "Load calc v2", 10_000, 50_000, "ended", null],
    ["B", "Meet - Coordination", 15_000, 50_000, "ended", true],
  ]);
  expect(readBrowserTabs(db.db, t0 + 50_001, t0 + 120_000)).toEqual([]);
  const shown = shownBrowserTabs(all, [
    { at: t0 + 2000, through: t0 + 4000, title: "Load calc - Helium" },
    { at: t0 + 30_000, through: t0 + 40_000, title: "News - Helium" },
  ]);
  expect(shown.map(({ tab, at }) => [tab, at - t0])).toEqual([
    ["A", 0],
    ["B", 0],
    ["B", 15_000],
  ]);
});
