import {
  bindFile,
  settingsRouteState,
  workQuery,
  type ActionReceipt,
  type Caller,
  type WorkKey,
} from "@pe/host-contracts/agent";
import { HOST_CONTEXT_HEADER } from "@pe/host-contracts/contracts";
import { reveal } from "@pe/host-contracts/credential-read";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, onTestFinished, test } from "vite-plus/test";
import { applyHome } from "../src/home-apply.ts";
import { mintContext, retireContext } from "../src/page-identity.ts";
import { bootHost, jsonReply, rawHttp } from "./action-host.ts";
import { settle } from "./effect-test.ts";
import {
  openPeaRun,
  peaCaller,
  permissionFile,
  permissionPointer,
  stageAsOlderPea,
  takeBackAsOlderPea,
} from "./pea-staged-permission.ts";

const file = permissionFile;
const key = bindFile(file);
const target = { at: "setting", tier: "user", owner: "pea", path: ["standing", "fans"] };
const POINTER = permissionPointer;
const REFUSED = /Only the person can change what Pea may do/;

async function open() {
  const host = await bootHost({ exchange: () => jsonReply({}, 409) });
  await openPeaRun(host);
  const person = mintContext({ kind: "human", via: "local" });
  const pea = mintContext(peaCaller);
  onTestFinished(async () => {
    retireContext(person);
    retireContext(pea);
    await host.close();
  });
  const by = {
    person: { [HOST_CONTEXT_HEADER]: reveal(person) },
    pea: { [HOST_CONTEXT_HEADER]: reveal(pea) },
    "a Page Pea drives": { [HOST_CONTEXT_HEADER]: reveal(pea), "x-pe-page": "helper" },
    "a Page the person opened": { [HOST_CONTEXT_HEADER]: reveal(person), "x-pe-page": "helper" },
  };
  type By = keyof typeof by;
  const send = async (who: By, path: string, body?: unknown, method = "POST") =>
    rawHttp(host.baseUrl + path, {
      headers: { "content-type": "application/json", ...by[who] },
      ...(body !== undefined && { method, body: JSON.stringify(body) }),
    });
  const route = (suffix = "") =>
    `/pe/route-state/settings${suffix}?${new URLSearchParams(workQuery(key))}`;
  const view = async () => {
    const { revision, doc } = JSON.parse((await send("person", route())).text);
    return { revision: revision as number, doc: settingsRouteState.schema.parse(doc) };
  };
  const act = async (who: By, command: string, input: object): Promise<ActionReceipt> => {
    const id = randomUUID();
    const sent = await send(who, "/actions", {
      id,
      key: command,
      target: { kind: "host" },
      input,
    });
    return sent.status < 300
      ? settle(host.journal.wait(id))
      : ({ state: "refused", error: sent.text } as never);
  };
  const onWork = async (who: By, command: string, input: object = {}) =>
    act(who, command, { ...input, work: { key, revision: (await view()).revision } });
  const patch = async (who: By, patches: object[]) =>
    send(who, route("/apply"), {
      expectedRevision: (await view()).revision,
      press: randomUUID(),
      patches,
    });
  const cells = async (who: By, edit: object) =>
    send(who, "/pe/cells/edit", {
      product: "settings",
      edits: [{ target, ...edit }],
      seen: [{ key, revision: (await view()).revision }],
      meta: { surface: { kind: "route", id: "settings" }, gestureId: randomUUID() },
    });
  const step = async (who: By, direction: "undo" | "redo", work: WorkKey = key) => {
    const works = [work];
    const read = await send(who, "/pe/reads/value", { read: "work.timeline", args: { works } });
    const expected = JSON.parse(read.text).value[direction];
    expect(expected, `${who} ${direction}: ${read.text}`).not.toBeNull();
    const query = new URLSearchParams(workQuery(work));
    return send(who, `/pe/route-state/settings/history?${query}`, { direction, works, expected });
  };
  const restoreLast = async (who: By) => {
    const { revision, history } = JSON.parse((await send(who, route())).text);
    return send(who, route("/apply"), {
      kind: "restore",
      expectedRevision: revision,
      restoreOf: revision,
      press: randomUUID(),
      patches: history.acks.at(-1).inverse,
    });
  };
  const path = join(host.userHome, file.path);
  const saved = () =>
    existsSync(path) ? (JSON.parse(readFileSync(path, "utf8")).standing?.fans ?? null) : null;
  return { host, send, route, view, act, onWork, patch, cells, step, restoreLast, path, saved };
}
type Opened = Awaited<ReturnType<typeof open>>;
const basis = { file, rawContent: "{}", sha256: null };
const adopted = async (h: Opened) =>
  expect(await h.onWork("person", "settings.adopt")).toMatchObject({ state: "succeeded" });

const ways: [string, (h: Opened) => Promise<{ text: string } | ActionReceipt>][] = [
  ["a cell edit", (h) => h.cells("pea", { value: "apply" })],
  ["a cell edit from a Page Pea drives", (h) => h.cells("a Page Pea drives", { value: "apply" })],
  [
    "a cell edit from a Page the person opened",
    (h) => h.cells("a Page the person opened", { value: "apply" }),
  ],
  [
    "a cell edit that names the field as a plain cell, from a Page the person opened",
    (h) =>
      h.cells("a Page the person opened", {
        target: { at: "cell", product: "settings", cell: "fields", subject: POINTER },
        value: "apply",
      }),
  ],
  [
    "a patch on the field",
    async (h) => (
      await adopted(h),
      h.patch("pea", [{ path: ["fields", POINTER, "edit"], value: { value: "apply" } }])
    ),
  ],
  [
    "a patch on the parent object",
    async (h) => (
      await adopted(h),
      h.patch("pea", [
        { path: ["fields", "/standing", "edit"], value: { value: { fans: "apply" } } },
      ])
    ),
  ],
  [
    "a patch of the raw text",
    async (h) => (
      await adopted(h),
      h.patch("pea", [
        {
          path: ["fields"],
          value: { "": { edit: { value: '{"standing":{"fans":"apply"}}' } } },
        },
      ])
    ),
  ],
  [
    "a new Work with the edit in it",
    (h) =>
      h.act("pea", "work.start", {
        key,
        seed: { basis, fields: { [POINTER]: { edit: { value: "apply" } } } },
      }),
  ],
];

test.each(ways)("Pea stages its own permission by %s, and the person's Save", async (_, stage) => {
  const h = await open();
  const answer = await stage(h);
  await h.onWork("person", "settings.apply");
  expect(h.saved()).toBeNull();
  expect(JSON.stringify(answer)).toMatch(REFUSED);
  expect(Object.values((await h.view()).doc.fields).some(({ edit }) => edit)).toBe(false);

  expect(JSON.parse((await h.cells("person", { value: "apply" })).text)).toMatchObject({
    ok: true,
  });
  expect(await h.onWork("person", "settings.apply")).toMatchObject({ state: "succeeded" });
  expect(h.saved()).toBe("apply");
});

test("Pea writes its permission file by no command, and does not press Save or Discard for the person", async () => {
  const h = await open();
  const direct = await h.act("pea", "settings.tiers.write", {
    owner: "pea",
    tier: "user",
    path: target.path,
    value: "apply",
    expectedSha256: null,
  });
  expect(h.saved()).toBeNull();
  expect(JSON.stringify(direct)).toMatch(REFUSED);

  await h.cells("person", { value: "apply" });
  const pressed = await h.onWork("pea", "settings.apply");
  expect(h.saved()).toBeNull();
  expect(JSON.stringify(pressed)).toMatch(REFUSED);
  expect(JSON.stringify(await h.onWork("pea", "settings.adopt", { replaceEdits: true }))).toMatch(
    REFUSED,
  );
  expect((await h.view()).doc.fields[POINTER]?.edit).toMatchObject({ value: "apply", by: "human" });

  expect(
    await h.act("person", "settings.tiers.write", {
      owner: "pea",
      tier: "user",
      path: target.path,
      value: "stage",
      expectedSha256: null,
    }),
  ).toMatchObject({ state: "succeeded" });
  expect(h.saved()).toBe("stage");
});

test("Pea does not move the user home to a folder that already grants the permission", async () => {
  const h = await open();
  const elsewhere = join(h.host.isolatedRoot, "elsewhere");
  mkdirSync(join(elsewhere, "Settings"), { recursive: true });
  writeFileSync(join(elsewhere, file.path), '{"standing":{"fans":"apply"}}');
  const moved = await h.send("pea", "/pe/homes", { user: elsewhere }, "PUT");
  expect(moved.status, moved.text).toBe(403);
  expect(moved.text).toMatch(/Only the person can move the user home/);
});

test("an edit Pea staged before this rule is not saved, by Save or by Undo, and the person replaces it", async () => {
  const h = await open();
  await stageAsOlderPea(h.host);
  const refused = await h.onWork("person", "settings.apply");
  expect(h.saved()).toBeNull();
  expect(refused).toMatchObject({
    state: "refused",
    error: expect.stringContaining("Pea staged a change to its own permission"),
  });

  const clear = await h.cells("person", { clear: true });
  expect(JSON.parse(clear.text)).toMatchObject({ ok: true });
  const works = [key];
  const timeline = await h.send("person", "/pe/reads/value", {
    read: "work.timeline",
    args: { works },
  });
  const undone = await h.send("person", h.route("/history"), {
    direction: "undo",
    works,
    expected: JSON.parse(timeline.text).value.undo,
  });
  expect(undone.status, undone.text).toBe(200);
  expect((await h.view()).doc.fields[POINTER]?.edit).toMatchObject({ by: "pea" });
  expect(await h.onWork("person", "settings.apply")).toMatchObject({ state: "refused" });
  expect(h.saved()).toBeNull();

  expect(JSON.parse((await h.cells("person", { value: "apply" })).text)).toMatchObject({
    ok: true,
  });
  expect(await h.onWork("person", "settings.apply")).toMatchObject({ state: "succeeded" });
  expect(h.saved()).toBe("apply");
});

test("Pea does not undo its own older save back to a wider permission", async () => {
  const h = await open();
  const identity = (caller: Caller) => ({ requestId: randomUUID(), caller, readOnly: false });
  const at = { tier: "user", root: h.host.userHome, path: h.path } as const;
  const services = h.host.services as never;
  const wide = await applyHome(
    services,
    at,
    '{"standing":{"fans":"apply"}}',
    null,
    identity({ kind: "human", via: "local" }),
  );
  if (!wide.ok) throw wide.refused;
  const narrow = await applyHome(
    services,
    at,
    '{"standing":{"fans":"stage"}}',
    wide.value.sha256,
    identity(peaCaller),
  );
  if (!narrow.ok) throw narrow.refused;
  const works = [key];
  const { undo } = JSON.parse(
    (await h.send("pea", "/pe/reads/value", { read: "work.timeline", args: { works } })).text,
  ).value;
  expect(undo).toMatchObject({ homeWrite: narrow.value.seq });
  const answer = await h.send("pea", h.route("/history"), {
    direction: "undo",
    works,
    expected: undo,
  });
  expect(h.saved()).toBe("stage");
  expect(answer.text).toMatch(REFUSED);
});

const doors = ["work.history", "work.apply with kind restore"] as const;
const others = ["a Page the person opened", "pea"] as const;
test.each(doors.flatMap((door) => others.map((who) => [door, who] as const)))(
  "through %s, %s does not bring back a permission edit that was taken back",
  async (door, who) => {
    const h = await open();
    if (who === "pea") {
      await stageAsOlderPea(h.host);
      await takeBackAsOlderPea(h.host);
    } else {
      await h.cells("person", { value: "apply" });
      expect((await h.step("person", "undo")).status).toBe(200);
    }
    const before = await h.view();
    expect(before.doc.fields[POINTER]?.edit ?? null).toBeNull();
    const answer = door === "work.history" ? await h.step(who, "redo") : await h.restoreLast(who);
    expect(await h.view()).toEqual(before);
    expect(answer.text).toMatch(REFUSED);
    await h.onWork("person", "settings.apply");
    expect(h.saved()).toBeNull();
  },
);

test("the person undoes and redoes their own permission edit, and a Page still undoes on another settings file", async () => {
  const h = await open();
  await h.cells("person", { value: "apply" });
  expect((await h.step("person", "undo")).status).toBe(200);
  expect((await h.view()).doc.fields[POINTER]?.edit ?? null).toBeNull();
  expect((await h.step("person", "redo")).status).toBe(200);
  expect((await h.view()).doc.fields[POINTER]?.edit).toMatchObject({ value: "apply", by: "human" });
  expect(JSON.parse((await h.restoreLast("person")).text)).toMatchObject({ ok: true });
  expect((await h.view()).doc.fields[POINTER]?.edit ?? null).toBeNull();

  const ducts = bindFile({ home: "firm", path: "Settings/ducts.json" });
  const friction = { at: "setting", tier: "firm", owner: "ducts", path: ["designFriction"] };
  const staged = await h.send("person", "/pe/cells/edit", {
    product: "settings",
    edits: [{ target: friction, value: 0.12 }],
    seen: [{ key: ducts, revision: 0 }],
    meta: { surface: { kind: "route", id: "settings" }, gestureId: randomUUID() },
  });
  expect(JSON.parse(staged.text)).toMatchObject({ ok: true });
  const undone = await h.step("a Page the person opened", "undo", ducts);
  expect(JSON.parse(undone.text)).toMatchObject({ ok: true, revision: 2 });
  expect(JSON.parse(undone.text).doc.fields["/designFriction"]?.edit ?? null).toBeNull();
});
