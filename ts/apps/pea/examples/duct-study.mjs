// pnpm --dir ts --filter @pe/pea bundle:reads
// node ts/apps/pea/examples/duct-study.mjs <args.json> <history-point> <observation-id>
// Use the original ducts.snapshot arguments, including any slots or labelParameter.
// {"kind":"ducts-snapshot","target":"doc-key","selector":{"kind":"from","unitId":6034271,"portIndex":1}}
// From an external script import the same bundle by its absolute path in the Host's checkout.
import { readFile } from "node:fs/promises";
import { savedRead, settingsTiers, spaceQuery } from "../dist/pea-reads.mjs";

const [file, point, observationId] = process.argv.slice(2);
const args = JSON.parse(await readFile(file, "utf8"));
const documentKey = args.target;
const snapshot = await savedRead("ducts.snapshot", args, point);
const { tiers } = await settingsTiers("ducts", documentKey);
const question = { kind: "census", census: { box: [0, 0, 0, 32, 20, 12] } };
const space = await spaceQuery({ documentKey, observationId, question });

// snapshot.value.body is the capture. Project settings need a bound project home.
console.log(JSON.stringify({ point, snapshot, tiers, space }, null, 2));
