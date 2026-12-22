import { readFile } from "node:fs/promises";
import { savedRead, settingsTiers, spaceQuery } from "../dist/pea-reads.mjs";

const [file, point, observationId] = process.argv.slice(2);
const args = JSON.parse(await readFile(file, "utf8"));
const documentKey = args.target;
const snapshot = await savedRead("ducts.snapshot", args, point);
const { tiers } = await settingsTiers("ducts", documentKey);
const question = { kind: "census", census: { box: [0, 0, 0, 32, 20, 12] } };
const space = await spaceQuery({ documentKey, observationId, question });

console.log(JSON.stringify({ point, snapshot, tiers, space }, null, 2));
