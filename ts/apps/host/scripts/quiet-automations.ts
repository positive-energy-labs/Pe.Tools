import { openPeDb, peDbSchema } from "@pe/host-internal/sqlite";
import { eq } from "drizzle-orm";
import { join } from "node:path";
import { contentRootsReady } from "../src/content-roots.ts";
import { desktopPeDbPath, resolveDesktopHostConfig } from "../src/desktop-config.ts";
import { listPackages, productPodsRoots } from "../src/pod-index.ts";
import { createPodJobs } from "../src/pod-jobs.ts";

const config = resolveDesktopHostConfig();
await contentRootsReady();
const podsRoots = [join(config.sourceRoot!, "examples", "pods"), ...productPodsRoots()];
const { packages } = await listPackages({ podsRoots });
const database = desktopPeDbPath(config);
const db = openPeDb(database);
const { kv } = peDbSchema;
const rows = db.db.select().from(kv).where(eq(kv.ns, "pod-automations")).all();
const asked = new Set(rows.map(({ key }) => key));
const jobs = createPodJobs({
  db,
  machine: config.stateTree(),
  origin: () => "http://127.0.0.1:1",
  loadPackages: async () => packages,
  runThread: async () => {
    throw Error("No Pea in quiet-automations.");
  },
});
for (const { job } of (await jobs.list()).jobs)
  if (!asked.has(`a:${job}`)) await jobs.set({ job, on: false });
db.close();
process.stdout.write(database);
