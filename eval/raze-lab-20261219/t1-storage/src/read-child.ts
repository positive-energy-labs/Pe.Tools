/** A brand-new process answers "what is on the adopted line and who did what": the cold-start read. */
import { openStore } from "./backends.ts";
import { Project } from "./domain.ts";

const [backend, dir, projectId] = process.argv.slice(2) as [string, string, string];
const t0 = performance.now();
const store = await openStore(backend, dir);
const project = new Project(store, projectId);
const head = (await project.head("carol/main"))!;
const timeline = await project.timeline(head);
const work = await project.workAt(head);
await store.close();
console.log(JSON.stringify({ ms: performance.now() - t0, commits: timeline.length, works: Object.keys(work).length }));
