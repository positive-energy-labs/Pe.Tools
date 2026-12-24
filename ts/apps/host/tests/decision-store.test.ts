import revitAnswers from "../../../packages/host-core/tests/project-home-answers.json" with { type: "json" };
import { wrote } from "./write-record.ts";
import {
  decisionBytes,
  decisionKey,
  decisionSubject,
  decisionSubjects,
  decisionSubjectSchema,
  feedDep,
  LastPerson,
  personKeySchema,
  uniqueIdSchema,
  type DecisionKey,
} from "@pe/host-contracts/agent";
import { HOST_CONTEXT_HEADER } from "@pe/host-contracts/contracts";
import { reveal } from "@pe/host-contracts/credential-read";
import { ContentStore, RequestIdentity, sha256Hex, type ContentAddress } from "@pe/host-core";
import { FeedDepsNoopLayer } from "@pe/host-core/reads";
import { citedDocument, decisionFolder } from "@pe/host-core/decisions";
import { contentDeps } from "@pe/host-core/homes";
import { Context, Effect, Option, Stream } from "effect";
import { spawn } from "node:child_process";
import { once } from "node:events";
import {
  chmodSync,
  cpSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { randomUUID } from "node:crypto";
import { join, toNamespacedPath } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { expect, test } from "vite-plus/test";
import {
  decisionPlace,
  openCitationVerb,
  seedCopiedSet,
  windowsRootChars,
} from "../src/decisions-verbs.ts";
import { resolveDesktopHostConfig } from "../src/desktop-config.ts";
import { reaches } from "../src/local/content-store.ts";
import { lastPersonState, sawPerson } from "../src/last-person.ts";
import { bindProjectFolder } from "../src/project-home-action.ts";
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
  expect(
    ok(await a.run(seedCopiedSet({ ...revitAnswers.bound, path: FOLDER, set: SET_B }))),
  ).toBeNull();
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

for (const [answer, { home, targeted }] of Object.entries({
  unbound: { home: null, targeted: /does not know which decision set/ },
  bound: { home: FOLDER, targeted: null },
  movedOrCopy: { home: FOLDER, targeted: /moved/ },
} as const))
  test(`Revit's own ${answer} answer keeps the sign-in and the project folder, so decisions are read and recorded, also after Revit closes`, async () => {
    const stamp = revitAnswers[answer as "unbound" | "bound" | "movedOrCopy"];
    const host = await bootHost({
      asksProjectHome: true,
      setupHomes: ({ isolatedRoot }) =>
        mkdirSync(join(isolatedRoot, "shared-drive", FOLDER), { recursive: true }),
      exchange: (_session, request) => {
        const { requestId, key, target } = JSON.parse(request.body ?? "{}");
        const result = key === "project.home.get" ? stamp : {};
        return jsonReply({ requestId, key, verdict: "ok", result, ranOn: target });
      },
    });
    const context = mintContext({ kind: "human", via: "local" });
    const headers = { "content-type": "application/json", [HOST_CONTEXT_HEADER]: reveal(context) };
    const act = async (key: string, target: unknown, input: unknown) => {
      const id = randomUUID();
      const body = JSON.stringify({ id, key, target, input });
      const sent = await rawHttp(`${host.baseUrl}/actions`, { method: "POST", headers, body });
      expect([200, 202], sent.text).toContain(sent.status);
      return (await settle(host.journal.wait(id))) as Record<string, unknown>;
    };
    const model = { kind: "document", key: DOC_KEY, fence: DOC_FENCE, session: SESSION_ID };
    const named = { folder: FOLDER, set: SET_A };
    try {
      await expect
        .poll(async () => (await settle(host.fleet.roster)).documents[0]?.projectHome)
        .toBe(home);
      const signedIn = Context.get(host.services, LastPerson).read;
      await expect.poll(() => settle(signedIn)).toEqual(Option.some(stamp.username));
      const record = (cfm: number, saw: string[]) =>
        act(
          "decisions.record",
          { kind: "host" },
          { ...named, decision: value(ROOM, cfm, "Said."), saw },
        );
      const first = await record(420, []);
      expect(first).toMatchObject({ state: "succeeded", result: { recorded: true } });
      const { sha256 } = first.result as { sha256: string };

      const read = await act("decisions.read", model, {});
      if (targeted)
        expect(read).toMatchObject({ state: "failed", error: expect.stringMatching(targeted) });
      else
        expect(read.result).toMatchObject({
          decisions: [{ key: ROOM, inEffect: { decision: { value: 420 } } }],
          heard: [{ person: stamp.username }],
        });

      await host.setSessions([]);
      expect(await record(380, [sha256])).toMatchObject({
        state: "succeeded",
        result: { recorded: true },
      });
      expect((await act("decisions.read", { kind: "host" }, named)).result).toMatchObject({
        decisions: [{ key: ROOM, inEffect: { decision: { value: 380 } } }],
        heard: [{ person: stamp.username }],
      });
    } finally {
      retireContext(context);
      await host.close();
    }
  });

test("Over HTTP a host records, reads back, refuses an unknown person, and answering copy seeds the new set", async () => {
  let stamp: Record<string, unknown> = {
    ...revitAnswers.movedOrCopy,
    path: FOLDER,
    set: SET_A,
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

const LEVELS = ["Pe.Tools", ".pe", "decisions", SET_A];
const splitNames = (name: string) => {
  const dot = name.lastIndexOf(".");
  const inside = (extra: string) => name.slice(0, dot) + extra + name.slice(dot);
  const after = [`${name} (1)`, `${name} 2`, `${name} (12)`];
  return dot < 0
    ? [...after, ` (1)${name}`]
    : [inside(" (1)"), inside(" 2"), inside(" 12"), ...after, inside(" (1) 2")];
};
const archiveNames = (name: string) =>
  [
    ...[" - old", "-old", ".bak", " backup", " - Copy", " (old)", "2", " 2025", " (2025)"].map(
      (end) => name + end,
    ),
    `Copy of ${name}`,
    `OLD ${name}`,
    `1 ${name}`,
    name.replace(/(?=\.)/, " 2025"),
  ].filter((archive) => archive !== name);
const contents = (root: string) =>
  Object.fromEntries(
    readdirSync(root, { recursive: true, withFileTypes: true })
      .map((entry) => join(entry.parentPath, entry.name))
      .sort()
      .map((path) => {
        const at = statSync(path);
        const held = at.isFile() ? [readFileSync(path, "latin1"), at.mtimeMs, at.ino] : "folder";
        return [path.slice(root.length), held];
      }),
  );
const at = { folder: FOLDER, set: SET_A };
const REPORT = "%PDF 420";
const REPORT_SHA = sha256Hex(new TextEncoder().encode(REPORT));
const citing = {
  ...value(ROOM, 420, "The report."),
  citations: [{ text: REPORT }],
};

async function splitProject(
  onTestFinished: Parameters<typeof shared>[0],
  level = "Pe.Tools",
  name = "Pe (1).Tools",
) {
  const shares = shared(onTestFinished);
  const [ana, ben] = [shares.host("ana"), shares.host("ben")];
  ana.saw("ana@firm");
  ben.saw("ben@firm");
  const project = join(shares.drive, FOLDER);
  const depth = LEVELS.indexOf(level);
  const above = join(project, ...LEVELS.slice(0, depth));
  const [own, split, aside] = [join(above, level), join(above, name), join(shares.drive, "aside")];
  const write = async (
    who: typeof ana,
    decision: Parameters<typeof ana.record>[0]["decision"],
    saw: string[] = [],
  ) => {
    const sent = ok(await who.record({ ...at, decision, saw }));
    if (!sent.recorded) throw Error("nothing unseen was open, so it records");
    return sent.sha256;
  };
  const first = await write(ana, citing);
  renameSync(own, aside);
  await sleep(5);
  const second = await write(ben, value(ROOM, 400, "Diffuser limit."));
  renameSync(aside, split);
  const otherComputer = () => {
    renameSync(own, aside);
    renameSync(split, own);
    renameSync(aside, split);
  };
  const splitFiles = join(split, ...LEVELS.slice(depth + 1));
  const opened = async (who: typeof ana) =>
    ok(await who.run(openCitationVerb(REPORT_SHA, at))).text();
  return {
    ...shares,
    ...{ ana, ben, project, write, first, second, own, split, splitFiles, otherComputer, opened },
  };
}

for (const level of LEVELS)
  for (const name of splitNames(level))
    test(`Two first records that split the project at ${name} read as one from both computers, and no read changes a byte`, async ({
      onTestFinished,
    }) => {
      const it = await splitProject(onTestFinished, level, name);
      const views = [];
      for (const who of [it.ben, it.ana]) {
        const before = contents(it.project);
        for (let round = 0; round < 2; round++) {
          const seen = ok(await who.read());
          expect(seen).toMatchObject({ unusable: 0, decisions: [{ contested: true }] });
          expect(seen.decisions[0]!.open.map((file) => file.sha256)).toEqual([it.second, it.first]);
          expect(await it.opened(who)).toBe(REPORT);
          views.push(seen);
        }
        expect(contents(it.project)).toEqual(before);
        it.otherComputer();
      }
      const theirs = join(it.splitFiles, `${it.first}.json`);
      renameSync(theirs, join(it.files(SET_A), `${it.first}.json`));
      rmSync(it.split, { recursive: true });
      views.push(ok(await it.ben.read()));
      for (const view of views) expect(view).toEqual(views[0]);
    });

for (const [level, name] of [
  ...LEVELS.flatMap((level) =>
    splitNames(level)
      .slice(0, 2)
      .map((name) => [level, name] as const),
  ),
  ...splitNames("blobs")
    .slice(0, 2)
    .map((name) => ["blobs", name] as const),
])
  test(`With only ${name}, reading, recording, citing, opening and starting a copy all use it and create no second folder`, async ({
    onTestFinished,
  }) => {
    const { drive, store, host } = shared(onTestFinished);
    const [ana, ben] = [host("ana"), host("ben")];
    ana.saw("ana@firm");
    ben.saw("ben@firm");
    const first = ok(await ana.record({ ...at, decision: citing, saw: [] }));
    if (!first.recorded) throw Error("nothing was open, so it records");
    const project = join(drive, FOLDER);
    const above = {
      "Pe.Tools": project,
      ".pe": join(store, ".."),
      [SET_A]: join(store, "decisions"),
    };
    const own = join((above as Record<string, string>)[level] ?? store, level);
    renameSync(own, join(own, "..", name));
    const before = contents(project);
    const missing = () => expect(existsSync(own)).toBe(false);

    expect(ok(await ben.read())).toMatchObject({
      unusable: 0,
      decisions: [{ replaces: [first.sha256] }],
    });
    expect(await ok(await ben.run(openCitationVerb(REPORT_SHA, at))).text()).toBe(REPORT);
    expect(
      await ben.record({ ...at, decision: value(ROOM, 390, "Unseen."), saw: [] }),
    ).toMatchObject({ failure: { problem: "decision.stale-view" } });
    expect(contents(project)).toEqual(before);

    await sleep(5);
    const later = "%PDF 390";
    const second = ok(
      await ben.record({
        ...at,
        decision: { ...value(ROOM, 390, "New report."), citations: [{ text: later }] },
        saw: [first.sha256],
      }),
    );
    expect(second).toMatchObject({ recorded: true, unusable: 0, standing: { contested: false } });
    missing();
    const laterSha = sha256Hex(new TextEncoder().encode(later));
    expect(await ok(await ana.run(openCitationVerb(laterSha, at))).text()).toBe(later);
    const stamp = { state: "bound", path: FOLDER, set: SET_B, from: SET_A, username: "ben@firm" };
    expect(ok(await ben.run(seedCopiedSet(stamp)))).toEqual({ from: SET_A, files: 2, skipped: 0 });
    expect(ok(await ana.read(SET_B))).toEqual(ok(await ana.read()));
    expect(await bindProjectFolder(project)).toEqual({ pointer: FOLDER });
    missing();
    const folders = readdirSync(project, { recursive: true, withFileTypes: true }).filter((entry) =>
      entry.isDirectory(),
    );
    expect(folders.map((entry) => entry.name).sort()).toEqual(
      ["Pe.Tools", ".pe", "decisions", "blobs", SET_A, SET_B]
        .map((folder) => (folder === level ? name : folder))
        .sort(),
    );
  });

test("Pe.Tools comes back empty while the decisions sit in Pe 2.Tools: both are read, records go into Pe.Tools, and late files join", async ({
  onTestFinished,
}) => {
  const it = await splitProject(onTestFinished, "Pe.Tools", "Pe 2.Tools");
  const late = join(it.base, "late");
  renameSync(it.own, late);
  mkdirSync(it.own);
  expect(ok(await it.ben.read())).toMatchObject({
    unusable: 0,
    decisions: [{ contested: false, replaces: [it.first] }],
  });
  const over = (saw: string[]) =>
    it.ben.record({ ...at, decision: value(ROOM, 390, "Mine."), saw });
  expect(await over([])).toMatchObject({ failure: { problem: "decision.stale-view" } });
  expect(readdirSync(it.own)).toEqual([]);
  const before = contents(it.split);
  await sleep(5);
  const third = await it.write(it.ben, value(ROOM, 390, "Mine."), [it.first]);
  expect(readdirSync(it.files(SET_A))).toEqual([`${third}.json`]);
  expect(contents(it.split)).toEqual(before);
  expect(ok(await it.ben.read()).decisions[0]).toMatchObject({
    contested: false,
    replaces: [third],
  });
  cpSync(late, it.own, { recursive: true });
  const joined = ok(await it.ben.read()).decisions[0]!;
  expect(joined.contested).toBe(true);
  expect(joined.replaces.toSorted()).toEqual([it.second, third].sort());
});

test("Recording over a decision that is only in the other folder is refused as stale, at first and after both were read", async ({
  onTestFinished,
}) => {
  const it = await splitProject(onTestFinished);
  const from = (saw: string[]) =>
    it.ben.record({ ...at, decision: value(ROOM, 390, "Closing what I saw."), saw });
  const stale = await from([it.second]);
  expect(stale).toMatchObject({ failure: { problem: "decision.stale-view", status: 409 } });
  expect(JSON.stringify(stale)).toContain(`${it.first} (ana@firm`);

  const shown = ok(await it.ben.read()).decisions[0]!.replaces;
  it.otherComputer();
  await sleep(5);
  const third = await it.write(it.ana, value(ROOM, 430, "Split it."), shown);
  it.otherComputer();
  expect(readdirSync(it.files(SET_A))).not.toContain(`${third}.json`);
  const late = await from(shown);
  expect(late).toMatchObject({ failure: { problem: "decision.stale-view", status: 409 } });
  expect(JSON.stringify(late)).toContain(third);
  expect(ok(await it.ben.read()).decisions[0]).toMatchObject({
    contested: false,
    inEffect: { sha256: third, decision: { value: 430 } },
  });
});

test("A file that is not whole in any folder counts as unusable, and one whole copy anywhere is enough", async ({
  onTestFinished,
}) => {
  const it = await splitProject(onTestFinished);
  const theirs = join(it.splitFiles, `${it.first}.json`);
  const mine = join(it.files(SET_A), `${it.first}.json`);
  const whole = readFileSync(theirs);
  writeFileSync(theirs, whole.subarray(0, 40));
  writeFileSync(mine, whole.subarray(0, 60));
  const damaged = join(it.split, ".pe", "blobs", REPORT_SHA);
  writeFileSync(damaged, "%PDF");
  expect(ok(await it.ben.read())).toMatchObject({ unusable: 1, decisions: [{ contested: false }] });
  expect(
    await it.ben.run(
      seedCopiedSet({ state: "bound", path: FOLDER, set: SET_B, from: SET_A, username: "b" }),
    ),
  ).toMatchObject({
    failure: { problem: "decision.copy-incomplete" },
  });
  writeFileSync(theirs, whole);
  expect(ok(await it.ben.read())).toMatchObject({ unusable: 0, decisions: [{ contested: true }] });
  expect(await it.ben.run(openCitationVerb(REPORT_SHA, at))).toMatchObject({
    failure: { problem: "decision.citation-damaged" },
  });
  mkdirSync(join(it.store, "blobs"));
  writeFileSync(join(it.store, "blobs", REPORT_SHA), REPORT);
  expect(await it.opened(it.ben)).toBe(REPORT);
  expect(readFileSync(mine)).toEqual(whole.subarray(0, 60));
  expect(readFileSync(damaged, "utf8")).toBe("%PDF");
});

test("Other sets, links and unrelated folders are never read or written", async ({
  onTestFinished,
}) => {
  const it = await splitProject(onTestFinished);
  const outside = join(it.base, "outside");
  renameSync(it.split, outside);
  for (const name of ["Pictures", "Pe Tools", "Tools.Pe", "Pe~conflict-7.Tools"])
    cpSync(outside, join(it.project, name), { recursive: true });
  symlinkSync(outside, join(it.project, "Pe (2).Tools"));
  const theirs = join(outside, ".pe", "decisions", SET_A);
  const copy = join(it.project, "Pe (3).Tools", ".pe", "decisions");
  mkdirSync(join(copy, SET_A), { recursive: true });
  cpSync(theirs, join(copy, SET_B), { recursive: true });
  symlinkSync(join(theirs, `${it.first}.json`), join(copy, SET_A, `${it.first}.json`));
  expect(ok(await it.ben.read())).toMatchObject({
    unusable: 0,
    decisions: [{ contested: false, replaces: [it.second] }],
  });
  expect(ok(await it.ben.read(SET_B)).decisions[0]).toMatchObject({ replaces: [it.first] });

  rmSync(it.own, { recursive: true });
  rmSync(join(it.project, "Pe (3).Tools"), { recursive: true });
  const kept = contents(outside);
  await it.write(it.ben, value(ROOM, 1, "A new folder."));
  expect(readdirSync(it.files(SET_A))).toHaveLength(1);
  expect(contents(outside)).toEqual(kept);
});

test("A folder that cannot be listed refuses the read and the record, never a clean result without its decisions", async ({
  onTestFinished,
}) => {
  const it = await splitProject(onTestFinished);
  await it.ana.stop();
  await it.ben.stop();
  for (const locked of [it.split, join(it.split, ".pe"), it.splitFiles, it.files(SET_A)]) {
    chmodSync(locked, 0);
    const read = await it.ben.read();
    const decision = value(ROOM, 390, "Mine.");
    const record = await it.ben.record({ ...at, decision, saw: [it.second] });
    chmodSync(locked, 0o700);
    for (const refused of [read, record])
      expect(refused).toMatchObject({ failure: { problem: "decision.folder-unreachable" } });
  }
  expect(ok(await it.ben.read())).toMatchObject({ decisions: [{ contested: true }] });
});

test("A project folder that keeps disappearing reads as every decision, as unusable files or as unreachable, never as fewer", async ({
  onTestFinished,
}) => {
  const it = await splitProject(onTestFinished);
  const flapping = spawn("python3", [
    "-c",
    "import os, sys, time\na, b = sys.argv[1:]\nend = time.time() + 2\nwhile time.time() < end:\n  os.rename(a, b); os.rename(b, a); time.sleep(0.00005)",
    join(it.drive, "Projects"),
    join(it.drive, "Away"),
  ]);
  const stopped = once(flapping, "exit");
  const seen = { all: 0, refused: 0, fewer: [] as unknown[] };
  while (flapping.exitCode === null) {
    const read = await it.ben.read();
    if (read._tag === "Failure") {
      expect(read.failure).toMatchObject({ problem: "decision.folder-unreachable" });
      seen.refused++;
      continue;
    }
    const { decisions, unusable } = read.success;
    const open = decisions[0]?.open.length ?? 0;
    if (open === 2) seen.all++;
    if (open + unusable !== 2) seen.fewer.push({ open, unusable });
  }
  await stopped;
  expect(seen.fewer).toEqual([]);
  expect(seen.all).toBeGreaterThan(0);
  expect(seen.refused).toBeGreaterThan(0);
}, 30_000);

test("A list that is open refreshes after its own user records into Pe 2.Tools, and a read publishes nothing", async ({
  onTestFinished,
}) => {
  const it = await splitProject(onTestFinished, "Pe.Tools", "Pe 2.Tools");
  rmSync(it.own, { recursive: true });
  const place = ok(await it.ben.run(decisionPlace(FOLDER, SET_A)));
  const changes: ContentAddress[] = [];
  const watching = it.ben.run(
    Effect.flatMap(ContentStore, (content) =>
      content.changes.pipe(
        Stream.runForEach((change) => Effect.sync(() => changes.push(change))),
        Effect.timeoutOption("1 second"),
      ),
    ),
  );
  await sleep(100);
  ok(await it.ben.read());
  ok(await it.ben.read());
  await sleep(200);
  expect(changes).toEqual([]);
  await it.write(it.ben, value(ROOM, 390, "Mine."), [it.first]);
  await watching;
  expect(changes.flatMap(contentDeps)).toContainEqual(
    feedDep.file(place.homeId, decisionFolder(place.set)),
  );
  expect(existsSync(it.own)).toBe(false);
});

test("Choosing a project folder creates its shared folders, and still works where they cannot be created", async ({
  onTestFinished,
}) => {
  const { drive, store } = shared(onTestFinished);
  mkdirSync(join(store, ".."));
  for (let round = 0; round < 2; round++) {
    expect(await bindProjectFolder(join(drive, FOLDER))).toEqual({ pointer: FOLDER });
    expect(readdirSync(store).sort()).toEqual(["blobs", "decisions"]);
  }
  const locked = join(drive, "Projects", "locked");
  mkdirSync(locked, { mode: 0o500 });
  onTestFinished(() => chmodSync(locked, 0o700));
  expect(await bindProjectFolder(locked)).toEqual({ pointer: "Projects/locked" });
  expect(readdirSync(locked)).toEqual([]);
});

for (const level of [...LEVELS, "blobs"])
  test(`Folders someone renamed from ${level === SET_A ? "a set" : level} as archives are neither read nor written, and a new record starts fresh`, async ({
    onTestFinished,
  }) => {
    const { drive, store, base, host } = shared(onTestFinished);
    const ana = host("ana");
    ana.saw("ana@firm");
    ok(await ana.record({ ...at, decision: citing, saw: [] }));
    const project = join(drive, FOLDER);
    const path = level === "blobs" ? ["Pe.Tools", ".pe", "blobs"] : LEVELS;
    const own = join(project, ...path.slice(0, path.indexOf(level) + 1));
    const aside = join(base, "aside");
    renameSync(own, aside);
    const archives = archiveNames(level).map((name) => join(own, "..", name));
    for (const archive of archives) cpSync(aside, archive, { recursive: true });
    const before = archives.map(contents);

    const decided = level === "blobs" ? 1 : 0;
    expect(ok(await ana.read())).toMatchObject({ unusable: 0, decisions: { length: decided } });
    expect(await ana.run(openCitationVerb(REPORT_SHA, at))).toMatchObject({ _tag: "Failure" });
    expect(existsSync(own)).toBe(false);
    if (level !== SET_A) {
      expect(await bindProjectFolder(project)).toEqual({ pointer: FOLDER });
      expect(readdirSync(store).sort()).toEqual(expect.arrayContaining(["blobs", "decisions"]));
    }
    const fresh = ok(
      await ana.record({
        ...at,
        decision: { ...value(JOIN, "ignore", "Stub."), citations: [{ text: "fresh" }] },
        saw: [],
      }),
    );
    expect(fresh.recorded).toBe(true);
    expect(ok(await ana.read())).toMatchObject({ unusable: 0, decisions: { length: decided + 1 } });
    expect(existsSync(own)).toBe(true);
    expect(archives.map(contents)).toEqual(before);
  });

async function openLists(onTestFinished: Parameters<typeof shared>[0]) {
  const shares = shared(onTestFinished);
  const ana = shares.host("ana");
  ana.saw("ana@firm");
  const project = join(shares.drive, FOLDER);
  const first = ok(await ana.record({ ...at, decision: citing, saw: [] }));
  if (!first.recorded) throw Error("nothing was open, so it records");
  const { homeId } = ok(await ana.run(decisionPlace(FOLDER, SET_A)));
  const list = { tier: "project", homeId, relPath: `.pe/decisions/${SET_A}` } as const;
  const setting = { tier: "project", homeId, relPath: "Settings/ducts.json" } as const;
  const store = <A, E>(use: (content: ContentStore["Service"]) => Effect.Effect<A, E>) =>
    ana.run(Effect.flatMap(ContentStore, use));
  const settings = join(project, "Pe.Tools", "Settings");
  const read = async () => {
    ok(await ana.read());
    ok(await ana.run(openCitationVerb(REPORT_SHA, at)));
    ok(await store((content) => content.read(setting)));
  };
  await read();
  const changes: ContentAddress[] = [];
  const stop = Promise.withResolvers<void>();
  const listening = store((content) =>
    content.changes.pipe(
      Stream.runForEach((change) => Effect.sync(() => changes.push(change))),
      Effect.raceFirst(Effect.promise(() => stop.promise)),
    ),
  );
  onTestFinished(async () => {
    stop.resolve();
    await listening;
  });
  const settled = async () => {
    await sleep(300);
    return changes.splice(0);
  };
  await settled();
  const theirs = (why: string) => {
    const bytes = decisionBytes({
      v: 1,
      ...value(JOIN, "ignore", why),
      recordedBy: personKeySchema.parse("cy@firm"),
      recordedAt: "2031-01-01T00:00:00.000Z",
      proposedBy: { kind: "pea" },
      replaces: [],
    });
    return { name: `${sha256Hex(bytes)}.json`, bytes };
  };
  const arrives = (folder: string, why: string) => {
    const { name, bytes } = theirs(why);
    mkdirSync(folder, { recursive: true });
    writeFileSync(join(folder, name), bytes);
  };
  return {
    ...{ ...shares, ana, project, first: first.sha256, list, setting, settings },
    ...{ store, read, settled, arrives },
  };
}

test("After decisions, a cited document and settings are read, Pe holds one watch, on the project folder and not inside Pe.Tools", async ({
  onTestFinished,
}) => {
  const it = await openLists(onTestFinished);
  mkdirSync(it.settings);
  await it.read();
  await it.settled();
  Object.assign(process.report, { excludeNetwork: true });
  const { libuv } = process.report.getReport() as unknown as {
    libuv: { type: string; filename?: string }[];
  };
  const project = toNamespacedPath(it.project);
  const held = libuv
    .flatMap(({ type, filename }) =>
      type === "fs_event" && filename ? [toNamespacedPath(filename)] : [],
    )
    .filter((path) => path.startsWith(project));
  expect(held.filter((path) => path === project)).toHaveLength(1);
  expect(held).toHaveLength(new Set(held).size);
  if (process.platform !== "linux") expect(held).toEqual([project]);
});

test("Renaming Pe.Tools as an archive while Pe runs: the next record starts a fresh Pe.Tools, and a coworker's file there refreshes the open list", async ({
  onTestFinished,
}) => {
  const it = await openLists(onTestFinished);
  const archive = join(it.project, "Pe.Tools 2025");
  renameSync(join(it.project, "Pe.Tools"), archive);
  expect(await it.settled()).toContainEqual(it.list);
  const kept = contents(archive);
  const fresh = ok(await it.ana.record({ ...at, decision: value(ROOM, 390, "New."), saw: [] }));
  if (!fresh.recorded) throw Error("the archive is not read, so nothing is open");
  expect(readdirSync(it.files(SET_A))).toEqual([`${fresh.sha256}.json`]);
  await it.settled();
  it.arrives(it.files(SET_A), "From another computer.");
  expect(await it.settled()).toContainEqual(it.list);
  expect(ok(await it.ana.read()).decisions).toHaveLength(2);
  expect(contents(archive)).toEqual(kept);
});

test("Only a file for the open list or setting refreshes it: not temporary files, archives, other project files or Pe's own settings write", async ({
  onTestFinished,
}) => {
  const it = await openLists(onTestFinished);
  writeFileSync(join(it.project, "notes.pdf"), "x");
  mkdirSync(join(it.project, "Drawings", ".pe", "decisions", SET_A), { recursive: true });
  writeFileSync(join(it.project, "Drawings", ".pe", "decisions", SET_A, "a.json"), "x");
  it.arrives(join(it.project, "Pe.Tools - old", ".pe", "decisions", SET_A), "Archived.");
  writeFileSync(join(it.files(SET_A), "half.json.tmp"), "x");
  writeFileSync(join(it.project, "Pe.Tools", "readme.txt"), "x");
  expect(await it.settled()).toEqual([]);

  it.arrives(join(it.project, "Pe 2.Tools", ".pe", "decisions", SET_A), "In a split copy.");
  expect(await it.settled()).toContainEqual(it.list);

  const save = (text: string) =>
    it.store((content) => content.write(it.setting, new TextEncoder().encode(text), "any"));
  ok(await save("{}"));
  expect(await it.settled()).toContainEqual(it.setting);
  ok(await save('{"designFriction":0.1}'));
  expect(await it.settled()).toEqual([it.setting]);
  writeFileSync(join(it.settings, "other.json"), "{}");
  expect(await it.settled()).toEqual([]);
  writeFileSync(join(it.settings, "ducts.json"), "{}");
  expect(new Set((await it.settled()).map((change) => change.relPath))).toEqual(
    new Set([it.setting.relPath]),
  );
});

test("A project folder that goes away and comes back is watched again", async ({
  onTestFinished,
}) => {
  const it = await openLists(onTestFinished);
  const away = join(it.base, "away");
  renameSync(it.project, away);
  await it.settled();
  expect(await it.ana.read()).toMatchObject({
    failure: { problem: "decision.folder-unreachable" },
  });
  cpSync(away, it.project, { recursive: true });
  await it.read();
  await it.settled();
  it.arrives(it.files(SET_A), "After it came back.");
  expect(await it.settled()).toContainEqual(it.list);
});

test("A watch event without a name reaches every open list and setting; a named one only its own", () => {
  const list = join("Pe.Tools", ".pe", "decisions", SET_A, "*");
  const setting = join("Pe.Tools", "Settings", "ducts.json");
  const reached = (event: string, name: string | null) =>
    [list, setting].map((path) => reaches(path, event, name));
  for (const event of ["change", "rename"]) expect(reached(event, null)).toEqual([true, true]);
  expect(reached("rename", "Pe.Tools")).toEqual([true, true]);
  expect(reached("change", "Pe.Tools")).toEqual([false, false]);
  const folder = join("Pe 2.Tools", ".pe", "decisions", SET_A);
  expect(reached("change", folder)).toEqual([false, false]);
  expect(reached("rename", join(folder, "a.json"))).toEqual([true, false]);
  expect(reached("rename", join(folder, "a.json.tmp"))).toEqual([false, false]);
  expect(reached("change", setting)).toEqual([false, true]);
});

test("A folder in the project that Pe may not open never stops it from reading settings or decisions", async ({
  onTestFinished,
}) => {
  const it = await openLists(onTestFinished);
  await it.ana.stop();
  mkdirSync(join(it.project, "Private"), { mode: 0 });
  onTestFinished(() => chmodSync(join(it.project, "Private"), 0o700));
  mkdirSync(it.settings);
  writeFileSync(join(it.settings, "ducts.json"), "{}");
  ok(await it.ana.run(decisionPlace(FOLDER, SET_A)));
  expect(ok(await it.store((content) => content.read(it.setting)))).toMatchObject({
    value: { sizeBytes: 2 },
  });
  expect(ok(await it.ana.read())).toMatchObject({ decisions: { length: 1 } });
});
