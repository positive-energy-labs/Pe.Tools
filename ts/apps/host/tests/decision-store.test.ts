import { wrote } from "./write-record.ts";
import {
  decisionBytes,
  decisionKey,
  decisionSubject,
  decisionSubjects,
  decisionSubjectSchema,
  personKeySchema,
  uniqueIdSchema,
  type DecisionKey,
} from "@pe/host-contracts/agent";
import { HOST_CONTEXT_HEADER } from "@pe/host-contracts/contracts";
import { reveal } from "@pe/host-contracts/credential-read";
import { RequestIdentity, sha256Hex } from "@pe/host-core";
import { FeedDepsNoopLayer } from "@pe/host-core/reads";
import { citedDocument } from "@pe/host-core/decisions";
import { Effect } from "effect";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { expect, test } from "vite-plus/test";
import {
  decisionPlace,
  openCitationVerb,
  seedCopiedSet,
  windowsRootChars,
} from "../src/decisions-verbs.ts";
import { resolveDesktopHostConfig } from "../src/desktop-config.ts";
import { lastPersonState, sawPerson } from "../src/last-person.ts";
import { mintContext, retireContext } from "../src/page-identity.ts";
import { FOLDER, human, ok, SET_A, shared } from "./decision-hosts.ts";
import { bootHost, DOC_FENCE, DOC_KEY, jsonReply, rawHttp, SESSION_ID } from "./action-host.ts";
import { settle } from "./effect-test.ts";

const SET_B = "b".repeat(32);
const subject = (id: string) =>
  decisionSubject({ keyKind: "UniqueId", key: uniqueIdSchema.parse(id) });
const keyOf = (key: Parameters<typeof decisionKey>[0]): DecisionKey =>
  JSON.parse(JSON.stringify(decisionKey(key)));
const JOIN = keyOf({
  product: "ducts",
  cell: "verdict",
  ruling: "join",
  subject: subject("duct-1"),
});
const ROOM = keyOf({ product: "rooms", cell: "cfm", subject: subject("room-7") });

const value = (key: DecisionKey, cfm: number | string, why: string) => ({
  kind: "value" as const,
  key,
  label: "Supply airflow",
  value: cfm,
  unit: "CFM",
  why,
});

test("A decision recorded on one computer is read on a coworker's, with its author, its cited document and both sides of a disagreement", async ({
  onTestFinished,
}) => {
  const { base, drive, store, files, host } = shared(onTestFinished);
  const a = host("ana");
  const b = host("ben");
  const at = { folder: FOLDER, set: SET_A };

  expect(await a.record({ ...at, decision: value(ROOM, 420, "report"), saw: [] })).toMatchObject({
    _tag: "Failure",
    failure: { _tag: "Refused", problem: "decision.person-unknown" },
  });
  expect(existsSync(store)).toBe(false);
  expect(ok(await b.read())).toEqual({ decisions: [], heard: [], unusable: 0 });

  a.saw("ana@firm");
  b.saw("ben@firm");
  const report = join(base, "load-report.pdf");
  writeFileSync(report, "%PDF room 7 needs 420 CFM");
  const first = ok(
    await a.record({
      ...at,
      decision: {
        ...value(ROOM, 420, "The load report says 420."),
        basis: { inputs: [], covers: [subject("room-9"), subject("room-7")], calc: "loads@1" },
        citations: [
          { path: report, page: 4, supports: "Room 7 420 CFM" },
          { text: '{"flow":"420 CFM ±5"}', label: "Fan.json", mediaType: "application/json" },
        ],
      },
      saw: [],
    }),
  );
  expect(first).toMatchObject({ recorded: true, standing: { contested: false } });
  if (!first.recorded) throw Error("unreachable");
  expect(readdirSync(files(SET_A))).toEqual([`${first.sha256}.json`]);

  const seen = ok(await b.read());
  expect(seen.decisions).toHaveLength(1);
  expect(seen.decisions[0]).toMatchObject({
    key: ROOM,
    contested: false,
    replaces: [first.sha256],
    inEffect: {
      sha256: first.sha256,
      decision: {
        value: 420,
        unit: "CFM",
        recordedBy: "ana@firm",
        proposedBy: { kind: "person", key: "ana@firm" },
        why: "The load report says 420.",
        replaces: [],
        basis: { covers: [subject("room-7"), subject("room-9")], calc: "loads@1" },
      },
    },
  });
  expect(seen.heard).toEqual([
    { person: "ana@firm", lastRecordedAt: seen.decisions[0]!.inEffect!.decision.recordedAt },
  ]);

  const cited = seen.decisions[0]!.inEffect!.decision;
  if (cited.kind !== "value") throw Error("ana recorded a value");
  const reportSha = sha256Hex(readFileSync(report));
  const composedSha = sha256Hex(new TextEncoder().encode('{"flow":"420 CFM ±5"}'));
  expect(cited.citations).toEqual([
    {
      sha256: reportSha,
      label: "load-report.pdf",
      page: 4,
      supports: "Room 7 420 CFM",
      mediaType: "application/pdf",
    },
    { sha256: composedSha, label: "Fan.json", mediaType: "application/json" },
  ]);
  expect(readdirSync(join(store, "blobs")).sort()).toEqual([reportSha, composedSha].sort());
  const place = ok(await b.run(decisionPlace(FOLDER, SET_A)));
  const text = async (sha256: string) =>
    new TextDecoder().decode(ok(await b.run(citedDocument(place, sha256))));
  expect(await text(reportSha)).toBe("%PDF room 7 needs 420 CFM");
  expect(await text(composedSha)).toBe('{"flow":"420 CFM ±5"}');
  const blob = join(store, "blobs", reportSha);
  writeFileSync(blob, "%PDF room 7 nee");
  expect(await b.run(citedDocument(place, reportSha))).toMatchObject({
    failure: { _tag: "Refused", problem: "decision.citation-damaged" },
  });
  rmSync(blob);
  expect(await b.run(citedDocument(place, reportSha))).toMatchObject({
    failure: { _tag: "Refused", problem: "decision.citation-missing" },
  });

  const held = () => [readdirSync(join(store, "blobs")).sort(), readdirSync(files(SET_A)).sort()];
  const unchanged = held();
  const refused = async (source: object) =>
    a.record({
      ...at,
      decision: {
        ...value(JOIN, "ignore", "Stub."),
        citations: [{ text: "never stored" }, source as { text: string }],
      },
      saw: [],
    });
  for (const [source, problem] of [
    [{ path: report, sha256: "0".repeat(64) }, "decision.citation-changed"],
    [{ path: join(base, "absent.pdf") }, "decision.citation"],
    [{ sha256: reportSha }, "decision.citation-missing"],
  ] as const) {
    expect(await refused(source)).toMatchObject({ failure: { _tag: "Refused", problem } });
    expect(held()).toEqual(unchanged);
  }
  writeFileSync(blob, "%PDF room 7 needs 420 CFM");

  const late = decisionBytes({
    v: 1,
    kind: "value",
    key: JOIN,
    label: "Ignore this join",
    value: "ignore",
    recordedBy: personKeySchema.parse("cy@firm"),
    recordedAt: "2031-01-01T00:00:00.000Z",
    proposedBy: { kind: "pea" },
    why: "Stub left for a future tenant.",
    replaces: [],
  });
  const lateName = `${sha256Hex(late)}.json`;
  writeFileSync(join(files(SET_A), lateName), late.slice(0, 40));
  writeFileSync(join(files(SET_A), `${"c".repeat(64)}.json`), late);
  writeFileSync(join(files(SET_A), `${lateName}.tmp`), late);
  writeFileSync(join(files(SET_A), "notes.txt"), "not a decision");
  expect(ok(await b.read())).toMatchObject({ decisions: [{ key: ROOM }], unusable: 2 });
  expect(ok(await b.read())).toMatchObject({ decisions: [{ key: ROOM }], unusable: 2 });
  writeFileSync(join(files(SET_A), lateName), late);
  const whole = ok(await b.read());
  expect(whole.decisions.map((d) => d.key.product).sort()).toEqual(["ducts", "rooms"]);
  expect(whole.heard.map((h) => h.person)).toEqual(["ana@firm", "cy@firm"]);
  expect(whole.unusable).toBe(1);

  b.reads.length = 0;
  await b.read();
  expect(b.reads.filter((path) => path.endsWith(`${first.sha256}.json`))).toEqual([]);
  expect(b.reads.filter((path) => path.endsWith(lateName))).toEqual([]);

  const anaFile = join(files(SET_A), `${first.sha256}.json`);
  renameSync(anaFile, join(base, "not-synced-yet"));
  await sleep(5);
  const second = ok(
    await b.record({ ...at, decision: value(ROOM, 400, "Diffuser limit."), saw: [] }),
  );
  if (!second.recorded) throw Error("ben saw nothing open, so his value records");
  renameSync(join(base, "not-synced-yet"), anaFile);

  for (const reader of [a, b]) {
    const both = ok(await reader.read(SET_A, ROOM)).decisions[0]!;
    expect(both.contested).toBe(true);
    expect(both.open.map((file) => file.sha256)).toEqual([second.sha256, first.sha256]);
    expect(both.inEffect).toMatchObject({ sha256: second.sha256, decision: { value: 400 } });
  }

  const count = readdirSync(files(SET_A)).length;
  const stale = await a.record({
    ...at,
    decision: value(ROOM, 430, "Split it."),
    saw: [first.sha256],
  });
  expect(stale).toMatchObject({
    _tag: "Failure",
    failure: { _tag: "Refused", problem: "decision.stale-view", status: 409 },
  });
  const said = JSON.stringify(stale);
  expect(said).toContain(`${second.sha256} (ben@firm`);
  expect(said).toContain("400");
  expect(readdirSync(files(SET_A)).length).toBe(count);
  const both = ok(await a.read(SET_A, ROOM)).decisions[0]!.replaces;
  expect([...both].sort()).toEqual([first.sha256, second.sha256].sort());

  await sleep(5);
  const closed = ok(
    await a.record(
      {
        ...at,
        decision: value(ROOM, 430, "Split it."),
        saw: both,
        proposedBy: { kind: "pea" },
      },
      human,
    ),
  );
  if (!closed.recorded) throw Error("ana saw both, so her value closes them");
  expect(closed.standing).toMatchObject({ contested: false, replaces: [closed.sha256] });
  expect(closed.unusable).toBe(1);
  rmSync(join(files(SET_A), `${"c".repeat(64)}.json`));
  expect(ok(await b.read()).unusable).toBe(0);
  const settled = ok(await b.read(SET_A, ROOM)).decisions[0]!;
  expect(settled.inEffect?.decision).toMatchObject({
    value: 430,
    proposedBy: { kind: "pea" },
    acceptedBy: "ana@firm",
    replaces: [first.sha256, second.sha256].sort(),
  });

  renameSync(join(files(SET_A), `${second.sha256}.json`), join(base, "not-synced-yet"));
  expect(ok(await b.read(SET_A, ROOM)).decisions[0]!.replaces).toEqual([closed.sha256]);
  renameSync(join(base, "not-synced-yet"), join(files(SET_A), `${second.sha256}.json`));

  const byPea = ok(
    await b.record(
      { ...at, decision: value(JOIN, "connect", "They share a plenum."), saw: [sha256Hex(late)] },
      { kind: "pea", context: "t3:t1:u1", thread: "t1" },
    ),
  );
  expect(byPea.standing.inEffect?.decision).toMatchObject({
    recordedBy: "ben@firm",
    proposedBy: { kind: "pea" },
  });
  expect(byPea.standing.inEffect?.decision.acceptedBy).toBeUndefined();

  await sleep(5);
  const withdrawn = ok(
    await b.record({
      ...at,
      decision: { kind: "withdrawal", key: ROOM, label: "Supply airflow", why: "Room removed." },
      saw: [closed.sha256],
    }),
  );
  expect(withdrawn).toMatchObject({
    recorded: true,
    standing: { inEffect: null, contested: false, open: [{ decision: { kind: "withdrawal" } }] },
  });
  expect(
    await b.record({
      ...at,
      decision: {
        kind: "withdrawal",
        key: keyOf({ product: "rooms", cell: "cfm", subject: subject("room-8") }),
        label: "Supply airflow",
        why: "",
      },
      saw: [],
    }),
  ).toMatchObject({ _tag: "Failure", failure: { problem: "decision.nothing-to-withdraw" } });

  const heard = Object.fromEntries(
    ok(await a.read()).heard.map(({ person, lastRecordedAt }) => [person, lastRecordedAt]),
  );
  expect(Object.keys(heard).sort()).toEqual(["ana@firm", "ben@firm", "cy@firm"]);
  expect(heard["ana@firm"]).toBe(settled.inEffect!.decision.recordedAt);
  expect(heard["ben@firm"]).toBe(withdrawn.standing.open[0]!.decision.recordedAt);
  expect(heard["cy@firm"]).toBe("2031-01-01T00:00:00.000Z");

  const before = ok(await b.read());
  await b.stop();
  expect(existsSync(b.cachePath)).toBe(true);
  for (const suffix of ["", "-wal", "-shm"]) rmSync(b.cachePath + suffix, { force: true });
  b.reads.length = 0;
  expect(ok(await b.read())).toEqual(before);
  expect(b.reads.length).toBeGreaterThan(0);
  expect(existsSync(b.cachePath)).toBe(true);

  const stamp = { state: "bound", path: FOLDER, set: SET_B, from: SET_A, username: "ana@firm" };
  expect(ok(await a.run(seedCopiedSet({ ...stamp, from: null })))).toBeNull();
  expect(ok(await a.run(seedCopiedSet({ ...stamp, state: "moved-or-copy" })))).toBeNull();
  const wholeFiles = readdirSync(files(SET_A)).filter(
    (name) =>
      /^[0-9a-f]{64}\.json$/.test(name) &&
      sha256Hex(readFileSync(join(files(SET_A), name))) === name.slice(0, 64),
  );
  expect(ok(await a.run(seedCopiedSet(stamp)))).toEqual({
    from: SET_A,
    files: wholeFiles.length,
    skipped: 0,
  });
  expect(readdirSync(files(SET_B)).sort()).toEqual(wholeFiles.sort());
  const copied = ok(await b.read(SET_B));
  expect(copied).toEqual(ok(await b.read(SET_A)));

  rmSync(join(files(SET_B), wholeFiles[0]!));
  writeFileSync(join(files(SET_B), wholeFiles[1]!), "half a co");
  expect(readdirSync(files(SET_B))).toHaveLength(wholeFiles.length - 1);
  expect(ok(await a.run(seedCopiedSet(stamp)))).toEqual({
    from: SET_A,
    files: wholeFiles.length,
    skipped: 0,
  });
  expect(ok(await a.read(SET_B))).toEqual(copied);
  for (const name of wholeFiles)
    expect(readFileSync(join(files(SET_B), name))).toEqual(readFileSync(join(files(SET_A), name)));

  await sleep(5);
  const diverged = ok(
    await b.record({
      folder: FOLDER,
      set: SET_B,
      decision: value(JOIN, "ignore", "The copy keeps the stub."),
      saw: [byPea.recorded ? byPea.sha256 : ""],
    }),
  );
  expect(diverged.recorded).toBe(true);
  expect(ok(await a.read(SET_A, JOIN)).decisions[0]!.inEffect?.decision).toMatchObject({
    value: "connect",
  });
  expect(ok(await a.read(SET_B, JOIN)).decisions[0]!.inEffect?.decision).toMatchObject({
    value: "ignore",
    replaces: [byPea.recorded ? byPea.sha256 : ""],
  });
  expect(readdirSync(files(SET_A)).filter((name) => wholeFiles.includes(name))).toHaveLength(
    wholeFiles.length,
  );

  const arriving = decisionBytes({
    v: 1,
    kind: "value",
    key: keyOf({ product: "rooms", cell: "cfm", subject: subject("room-9") }),
    label: "Supply airflow",
    value: 310,
    unit: "CFM",
    recordedBy: personKeySchema.parse("cy@firm"),
    recordedAt: "2031-02-01T00:00:00.000Z",
    proposedBy: { kind: "pea" },
    why: "Recorded on a third computer, still syncing.",
    replaces: [],
  });
  const arrivingName = `${sha256Hex(arriving)}.json`;
  writeFileSync(join(files(SET_A), arrivingName), arriving.slice(0, 60));
  const sourceWhole =
    readdirSync(files(SET_A)).filter((name) => /^[0-9a-f]{64}\.json$/.test(name)).length - 1;
  const partial = await a.run(seedCopiedSet(stamp));
  expect(partial).toMatchObject({
    _tag: "Failure",
    failure: { _tag: "Refused", problem: "decision.copy-incomplete" },
  });
  expect(JSON.stringify(partial)).toContain(`${sourceWhole} of the original's decisions`);
  expect(JSON.stringify(partial)).toContain("1 file");
  expect(JSON.stringify(partial)).toContain("decisions.seed");
  expect(readdirSync(files(SET_B))).not.toContain(arrivingName);
  writeFileSync(join(files(SET_A), arrivingName), arriving);
  expect(ok(await a.run(seedCopiedSet(stamp)))).toEqual({
    from: SET_A,
    files: sourceWhole + 1,
    skipped: 0,
  });
  const rerun = ok(await b.read(SET_B));
  expect(rerun.unusable).toBe(0);
  expect(
    rerun.decisions.map((d) => d.inEffect?.decision.kind === "value" && d.inEffect.decision.value),
  ).toContain(310);
  expect(ok(await b.read(SET_B, JOIN)).decisions[0]).toMatchObject({
    contested: false,
    open: [{ sha256: diverged.recorded ? diverged.sha256 : "" }],
    inEffect: { decision: { value: "ignore" } },
  });

  for (const name of readdirSync(store, { recursive: true, withFileTypes: true })) {
    if (!name.isFile()) continue;
    const text = readFileSync(join(name.parentPath, name.name), "latin1");
    for (const mark of [base, "runtime", "cache.db", "pe.db"])
      expect(text.includes(mark), `${name.name} names ${mark}`).toBe(false);
  }
  expect(readdirSync(store).sort()).toEqual(["blobs", "decisions"]);

  const deep = `Projects/${"x".repeat(160)}`;
  mkdirSync(join(drive, deep), { recursive: true });
  const long = await a.record({
    folder: deep,
    set: SET_A,
    decision: value(ROOM, 1, "too deep"),
    saw: [],
  });
  expect(long).toMatchObject({ _tag: "Failure", failure: { problem: "decision.path-too-long" } });
  expect(readdirSync(join(drive, deep))).toEqual([]);

  const online = ok(await b.read());
  renameSync(join(drive, FOLDER), join(drive, "Projects", "offline"));
  for (const refused of [
    await b.read(),
    await b.record({ ...at, decision: value(ROOM, 2, "offline"), saw: [] }),
  ])
    expect(refused).toMatchObject({
      _tag: "Failure",
      failure: { _tag: "Refused", problem: "decision.folder-unreachable", status: 503 },
    });
  renameSync(join(drive, "Projects", "offline"), join(drive, FOLDER));
  expect(ok(await b.read())).toEqual(online);
});

test("Recording again with the same file repairs its damaged copy, and a coworker's host opens it", async ({
  onTestFinished,
}) => {
  const { base, store, host } = shared(onTestFinished);
  const a = host("ana");
  const b = host("ben");
  const at = { folder: FOLDER, set: SET_A };
  a.saw("ana@firm");
  const report = join(base, "load-report.pdf");
  const words = "%PDF room 7 needs 420 CFM";
  writeFileSync(report, words);
  const sha256 = sha256Hex(readFileSync(report));
  const record = async (saw: string[]) =>
    ok(
      await a.record({
        ...at,
        decision: { ...value(ROOM, 420, "The report."), citations: [{ path: report, sha256 }] },
        saw,
      }),
    );
  const first = await record([]);
  if (!first.recorded) throw Error("nothing was open, so it records");
  const blob = join(store, "blobs", sha256);
  writeFileSync(blob, words.slice(0, 15));
  expect(await b.run(openCitationVerb(sha256, at))).toMatchObject({
    failure: { _tag: "Refused", problem: "decision.citation-damaged" },
  });

  expect(await record([first.sha256])).toMatchObject({ recorded: true });
  expect(readFileSync(blob, "utf8")).toBe(words);
  expect(await ok(await b.run(openCitationVerb(sha256, at))).text()).toBe(words);
});

const MAC_MOUNT = "Library/CloudStorage/GoogleDrive-a@example.test";

test("A Mac counts a Drive folder as the Windows path a coworker opens, up to the same limit", async ({
  onTestFinished,
}) => {
  const below = (chars: number) => `Shared drives/${"é".repeat(chars - 14)}`;
  for (const chars of [20, 169, 170])
    expect(windowsRootChars(`/Users/x/${MAC_MOUNT}/${below(chars)}`)).toBe(
      windowsRootChars(`G:\\${below(chars).replaceAll("/", "\\")}`),
    );
  for (const root of [
    "G:\\Shared drives\\clinic\\Pe.Tools",
    "C:\\Library\\CloudStorage\\x\\clinic",
    "\\\\server\\share\\clinic",
    "/Users/x/Documents/clinic/Pe.Tools",
    "/Users/x/Library/CloudStorage/clinic",
  ])
    expect(windowsRootChars(root)).toBe(root.length);

  const { drive, host } = shared(onTestFinished, MAC_MOUNT);
  const a = host("ana");
  a.saw("ana@firm");
  const record = (folder: string) => {
    mkdirSync(join(drive, folder), { recursive: true });
    return a.record({ folder, set: SET_A, decision: value(ROOM, 420, "report"), saw: [] });
  };
  const rootOf = (chars: number) =>
    `Projects/${"x".repeat(chars - "G:\\Projects\\\\Pe.Tools".length)}`;
  expect(ok(await record(rootOf(172)))).toMatchObject({ recorded: true });
  const refused = await record(rootOf(173));
  expect(refused).toMatchObject({ failure: { problem: "decision.path-too-long", status: 409 } });
  expect(JSON.stringify(refused)).toContain("sits 173 characters deep, counted as a Windows path");
  expect(readdirSync(join(drive, rootOf(173)))).toEqual([]);
});

test("A write the disk refuses is logged once with its OS code; conflicts and failed reads are not logged", async ({
  onTestFinished,
}) => {
  const { drive, store, files, host } = shared(onTestFinished);
  const a = host("ana");
  a.saw("ana@firm");
  const at = { folder: FOLDER, set: SET_A };
  const said: string[] = [];
  const warn = console.warn;
  console.warn = (...parts: unknown[]) => void said.push(parts.join(" "));
  onTestFinished(() => {
    console.warn = warn;
  });
  const citing = (key: DecisionKey) => ({
    ...at,
    decision: { ...value(key, 420, "report"), citations: [{ text: "420 CFM" }] },
    saw: [],
  });
  ok(await a.record(citing(ROOM)));
  const [blob] = readdirSync(join(store, "blobs"));
  writeFileSync(join(store, "blobs", blob!), "420");
  ok(await a.record(citing(JOIN)));
  renameSync(join(drive, FOLDER), join(drive, "offline"));
  expect(await a.read()).toMatchObject({ failure: { problem: "decision.folder-unreachable" } });
  renameSync(join(drive, "offline"), join(drive, FOLDER));
  expect(said).toEqual([]);

  const held = readdirSync(files(SET_A));
  const other = keyOf({ product: "rooms", cell: "cfm", subject: subject("room-8") });
  chmodSync(files(SET_A), 0o500);
  onTestFinished(() => chmodSync(files(SET_A), 0o700));
  const refused = await a.record({ ...at, decision: value(other, 1, "report"), saw: [] });
  expect(refused).toMatchObject({ failure: { problem: "decision.folder-unreachable" } });
  expect(JSON.stringify(refused)).toContain("(denied, EACCES)");
  expect(said).toHaveLength(1);
  expect(said[0]).toMatch(/^Could not write a home file: Error: EACCES: permission denied/);
  expect(readdirSync(files(SET_A))).toEqual(held);
});

test("Over HTTP a host records, reads back, refuses an unknown person, and answering copy seeds the new set", async () => {
  let stamp: Record<string, unknown> = {
    state: "moved-or-copy",
    path: FOLDER,
    set: SET_A,
    from: null,
    username: "ana@firm",
  };
  let seen = (_key: string) => {};
  const host = await bootHost({
    exchange: (_session, request) => {
      const sent = JSON.parse(request.body ?? "{}");
      if (String(sent.key).startsWith("project.home.")) seen(sent.key);
      if (sent.key === "project.home.answer")
        stamp = { ...stamp, state: "bound", set: SET_B, from: SET_A };
      return jsonReply({
        requestId: sent.requestId,
        key: sent.key,
        verdict: "ok",
        result: String(sent.key).startsWith("project.home.") ? stamp : {},
        touched:
          sent.key === "project.home.answer"
            ? wrote(["Answer"], { modified: [1] })
            : { kind: "none" },
        ranOn: sent.target,
      });
    },
  });
  const context = mintContext({ kind: "human", via: "local" });
  const headers = { "content-type": "application/json", [HOST_CONTEXT_HEADER]: reveal(context) };
  const act = async (key: string, target: unknown, input: unknown) => {
    const id = randomUUID();
    const sent = await rawHttp(`${host.baseUrl}/actions`, {
      method: "POST",
      headers,
      body: JSON.stringify({ id, key, target, input }),
    });
    expect([200, 202], sent.text).toContain(sent.status);
    return (await settle(host.journal.wait(id))) as Record<string, unknown>;
  };
  const read = (set: string) => act("decisions.read", { kind: "host" }, { folder: FOLDER, set });
  try {
    const project = join(host.isolatedRoot, "shared-drive", FOLDER);
    const input = {
      folder: FOLDER,
      set: SET_A,
      decision: value(ROOM, 420, "The load report says 420."),
      saw: [],
    };
    expect(await read(SET_A)).toMatchObject({
      state: "failed",
      status: 503,
      error: expect.stringContaining("not the same as nothing decided"),
    });
    mkdirSync(project, { recursive: true });
    expect(await read(SET_A)).toMatchObject({
      state: "succeeded",
      result: { decisions: [], heard: [] },
    });

    const unknown = await act("decisions.record", { kind: "host" }, input);
    expect(unknown).toMatchObject({ state: "failed", status: 409 });
    expect(JSON.stringify(unknown)).toContain("never seen an Autodesk sign-in");
    expect(existsSync(join(project, "Pe.Tools", ".pe"))).toBe(false);

    sawPerson(
      lastPersonState({ ...resolveDesktopHostConfig(), serviceName: host.serviceName }),
      "ana@firm",
    );
    const recorded = await act("decisions.record", { kind: "host" }, input);
    expect(recorded).toMatchObject({ state: "succeeded", result: { recorded: true } });
    const sha256 = (recorded.result as { sha256: string }).sha256;
    const file = join(project, "Pe.Tools", ".pe", "decisions", SET_A, `${sha256}.json`);
    expect(sha256Hex(readFileSync(file))).toBe(sha256);
    expect((await read(SET_A)).result).toMatchObject({
      decisions: [{ key: ROOM, replaces: [sha256], inEffect: { decision: { value: 420 } } }],
      heard: [{ person: "ana@firm" }],
    });
    expect(
      await act("decisions.record", { kind: "host" }, { ...input, saw: ["f".repeat(64)] }),
    ).toMatchObject({ state: "failed", status: 409, error: expect.stringContaining(sha256) });

    const asked: string[] = [];
    seen = (key) => asked.push(key);
    await settle(
      host.revitRead
        .native("project.home.get", {
          via: null,
          request: {},
          target: { kind: "document", key: DOC_KEY, fence: DOC_FENCE, session: SESSION_ID },
        })
        .pipe(
          Effect.provide(FeedDepsNoopLayer),
          Effect.provideService(RequestIdentity, {
            requestId: randomUUID(),
            caller: { kind: "human", via: "local" },
            readOnly: true,
          }),
        ),
    );
    renameSync(project, `${project}-offline`);
    const offline = await rawHttp(`${host.baseUrl}/actions`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        id: randomUUID(),
        key: "project.home.answer",
        target: { kind: "document", key: DOC_KEY, fence: DOC_FENCE, session: SESSION_ID },
        input: { answer: "copy" },
      }),
    });
    expect(offline.status).toBe(503);
    expect(JSON.parse(offline.text).error).toMatchObject({
      code: "decision.folder-unreachable",
      details: { notDispatched: true },
    });
    expect(asked).toEqual(["project.home.get"]);
    expect(stamp.state).toBe("moved-or-copy");
    renameSync(`${project}-offline`, project);

    const answered = await act(
      "project.home.answer",
      { kind: "document", key: DOC_KEY, fence: DOC_FENCE, session: SESSION_ID },
      { answer: "copy" },
    );
    expect(answered).toMatchObject({
      state: "succeeded",
      result: { set: SET_B, from: SET_A, seeded: { from: SET_A, files: 1, skipped: 0 } },
    });
    expect(readdirSync(join(project, "Pe.Tools", ".pe", "decisions", SET_B))).toEqual([
      `${sha256}.json`,
    ]);
    expect((await read(SET_B)).result).toEqual((await read(SET_A)).result);

    const model = { kind: "document", key: DOC_KEY, fence: DOC_FENCE, session: SESSION_ID };
    const inCopy = await act(
      "decisions.record",
      { kind: "host" },
      {
        ...input,
        set: SET_B,
        decision: value(ROOM, 380, "The copy has a smaller room."),
        saw: [sha256],
      },
    );
    expect(inCopy).toMatchObject({ state: "succeeded", result: { recorded: true, unusable: 0 } });
    const late = decisionBytes({
      v: 1,
      kind: "value",
      key: JOIN,
      label: "Ignore this join",
      value: "ignore",
      recordedBy: personKeySchema.parse("cy@firm"),
      recordedAt: "2031-01-01T00:00:00.000Z",
      proposedBy: { kind: "pea" },
      why: "Recorded in the original, still syncing.",
      replaces: [],
    });
    const lateFile = join(
      project,
      "Pe.Tools",
      ".pe",
      "decisions",
      SET_A,
      `${sha256Hex(late)}.json`,
    );
    writeFileSync(lateFile, late.slice(0, 50));
    expect((await read(SET_A)).result).toMatchObject({ unusable: 1 });
    expect(await act("decisions.seed", model, {})).toMatchObject({
      state: "failed",
      error: expect.stringMatching(/1 of the original's decisions.*1 file.*decisions\.seed/s),
    });
    writeFileSync(lateFile, late);
    expect(await act("decisions.seed", model, {})).toMatchObject({
      state: "succeeded",
      result: { from: SET_A, files: 2, skipped: 0 },
    });
    expect((await read(SET_B)).result).toMatchObject({
      unusable: 0,
      decisions: expect.arrayContaining([
        expect.objectContaining({
          key: ROOM,
          contested: false,
          replaces: [(inCopy.result as { sha256: string }).sha256],
        }),
        expect.objectContaining({ key: JOIN, replaces: [sha256Hex(late)] }),
      ]),
    });
    expect(await act("decisions.seed", { kind: "host" }, {})).toMatchObject({ state: "failed" });
  } finally {
    retireContext(context);
    await host.close();
  }
});

test("A nested link written as outer/inner is refused as a decision subject", () => {
  const nested = (links: string[]) =>
    decisionSubjects.subjectCode({
      keyKind: "UniqueId",
      key: uniqueIdSchema.parse("element-1"),
      placement: { host: "", links: links.map((link) => uniqueIdSchema.parse(link)) },
    });
  expect(decisionSubjectSchema.safeParse(nested(["outer", "inner"])).success).toBe(true);
  const joined = decisionSubjectSchema.safeParse(nested(["outer/inner"]));
  expect(joined.success).toBe(false);
  expect(joined.error?.issues[0]?.message).toContain("never 'outer/inner'");
});
