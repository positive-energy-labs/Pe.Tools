import { implement } from "@pe/host-internal/product";
import { product } from "@pe/rooms-contract/product";
import { emits, files, http, local } from "./bodies.ts";
import { readings } from "./readings.ts";
import { roomWrite, roomsSheet } from "./rooms.ts";
import { takeoffWrite, takeoffSync, type Deps } from "./takeoffs.ts";
/** The host half of both routes: one body per declared reading and command. */
export const host = implement<typeof product, Deps>(product, {
  readings,
  commands: {
    "rooms.partition": (deps) => roomWrite("rooms.partition", false, deps),
    "rooms.partition.preview": (deps) => roomWrite("rooms.partition", true, deps),
    "rooms.draw": (deps) => roomWrite("rooms.draw", false, deps),
    "rooms.draw.preview": (deps) => roomWrite("rooms.draw", true, deps),
    "rooms.merge": (deps) => roomWrite("rooms.merge", false, deps),
    "rooms.merge.preview": (deps) => roomWrite("rooms.merge", true, deps),
    "takeoffs.adopt": (deps) => takeoffWrite("takeoffs.adopt", false, deps),
    "takeoffs.adopt.preview": (deps) => takeoffWrite("takeoffs.adopt", true, deps),
    "takeoffs.partition": (deps) => takeoffWrite("takeoffs.partition", false, deps),
    "takeoffs.partition.preview": (deps) => takeoffWrite("takeoffs.partition", true, deps),
    "takeoffs.sync": (deps) => takeoffSync(false, deps),
    "takeoffs.sync.preview": (deps) => takeoffSync(true, deps),
    "sheet.plan": roomsSheet("sheet.plan"),
    "sheet.apply": roomsSheet("sheet.apply"),
  },
  http,
  local: { ...local, "rhvac.sync": { stepKind: "rhvac" }, "rhvac.launch": { stepKind: "rhvac" } },
  files,
  emits,
});
