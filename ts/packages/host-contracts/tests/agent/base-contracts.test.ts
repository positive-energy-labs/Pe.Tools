import { createHash } from "node:crypto";
import { expect, test } from "vite-plus/test";
import { diffCell, type CellKind } from "../../src/agent/cell-kind.ts";
import { httpRoutes } from "../../src/agent/command-catalog.ts";
import {
  decisionKey,
  decisionKeyCode,
  decisionKeySchema,
  decisionSetIdSchema,
  decisionSubject,
  decisionSubjectSchema,
  decisionSubjects,
  linkedElement,
  personKeySchema,
} from "../../src/agent/decision-key.ts";
import {
  decisionBytes,
  decisionsCommands,
  decisionSchema,
  readDecision,
  standing,
  type DecisionFile,
} from "../../src/agent/decision.ts";
import { cellTargetId, cellTargetSchema, editMetaSchema } from "../../src/agent/edit-meta.ts";
import {
  checkReading,
  readingDeclarationSchema,
  readingNameSchema,
} from "../../src/agent/reading-handle.ts";
import { subjects, uniqueIdSchema } from "../../src/agent/subject-code.ts";
import { decode as decodeRuntime } from "../../src/agent/subject-ref.ts";

test("Pea can omit the body when listing alternatives and must provide one to fork", () => {
  const request = { params: {}, query: { document: "doc:central" } };
  const list = httpRoutes["alternatives.list"].input;
  expect(list.safeParse(request).success).toBe(true);
  expect(list.safeParse({ ...request, body: {} }).success).toBe(false);
  expect(httpRoutes["alternatives.fork"].input.safeParse(request).success).toBe(false);
});

const set = decisionSetIdSchema.parse("0123456789abcdef0123456789abcdef");
const uid = (text: string) => uniqueIdSchema.parse(text);
const duct = uid("a1b2c3d4-0000-4000-8000-000000000001-0004f2a1");
const other = uid("a1b2c3d4-0000-4000-8000-000000000001-0004f2a2");
const link = uid("a1b2c3d4-0000-4000-8000-000000000001-0009aa10");
const otherLink = uid("a1b2c3d4-0000-4000-8000-000000000001-0009aa11");
const [ductS, otherS] = [duct, other].map((key) => decisionSubject({ keyKind: "UniqueId", key }));
const kai = personKeySchema.parse("kai.autodesk");
const file = (input: unknown): DecisionFile => {
  const bytes = decisionBytes(input as never);
  const read = readDecision(bytes);
  if (!read.ok) throw Error(read.reason);
  return { sha256: createHash("sha256").update(bytes).digest("hex"), decision: read.decision };
};
const chosen = decisionKey({
  product: "hydronic",
  cell: "chosen",
  subject: decisionSubject({ keyKind: "UniqueId", key: duct }),
});
const value = (mm: number, extra: Record<string, unknown> = {}) => ({
  v: 1,
  kind: "value",
  key: chosen,
  label: "Chosen diameter",
  value: mm,
  unit: "mm",
  recordedBy: kai,
  recordedAt: "2026-12-24T10:00:00.000Z",
  proposedBy: { kind: "person", key: kai },
  why: "",
  replaces: [],
  ...extra,
});

test("a decision subject is relative to its set: a linked element is its link instance and itself", () => {
  const linked = linkedElement(link, duct);
  expect(linked).toBe(`UniqueId:${duct}@/${link}`);
  const ref = decisionSubjects.subjectOf(linked as never);
  expect(ref).toEqual({ keyKind: "UniqueId", key: duct, placement: { host: "", links: [link] } });
  expect(decisionSubject(ref)).toBe(linked);
  const port = decisionSubject({ keyKind: "UniqueId", key: duct, sub: { port: 1 } });
  expect(decisionSubject(decisionSubjects.subjectOf(port as never))).toBe(port);
  expect(() => decisionSubject({ keyKind: "UniqueId", key: duct, source: "" })).toThrow();
  expect(decisionSubjectSchema.safeParse(`UniqueId:${duct}~`).success).toBe(false);
});

test("the host slot refuses a document path, and the runtime codecs refuse a decision subject", () => {
  const path = "C:\\Models\\project-a.rvt";
  const hosted = subjects.subjectCode({
    keyKind: "UniqueId",
    key: duct,
    placement: { host: path, links: [link] },
  });
  expect(subjects.decode(hosted).ok).toBe(true);
  expect(decisionSubjects.decode(hosted)).toMatchObject({ ok: false, code: "bad-placement" });
  expect(decisionSubjectSchema.safeParse(hosted).success).toBe(false);
  for (const host of [set, "."])
    expect(decisionSubjectSchema.safeParse(`UniqueId:${duct}@${host}/${link}`).success).toBe(false);
  const sourced = subjects.subjectCode({ keyKind: "UniqueId", key: duct, source: path });
  expect(decisionSubjectSchema.safeParse(sourced).success).toBe(false);
  expect(
    decisionKeySchema.safeParse({ product: "ducts", cell: "roles", subject: hosted }).success,
  ).toBe(false);

  const linked = linkedElement(link, duct);
  expect(subjects.decode(linked)).toMatchObject({ ok: false, code: "bad-placement" });
  expect(decodeRuntime(linked)).toMatchObject({ ok: false, code: "bad-placement" });
  expect(decisionSetIdSchema.safeParse(path).success).toBe(false);
});

test("a Save As copy, and a copy of that copy, find, replace and withdraw a linked-element decision from files copied verbatim", () => {
  const [a, b, c] = ["a", "b", "c"].map((digit) => decisionSetIdSchema.parse(digit.repeat(32)));
  const key = () =>
    decisionKey({ product: "loads", cell: "uValue", subject: linkedElement(link, duct) });
  const folders = new Map<string, Map<string, Uint8Array>>([[a!, new Map()]]);
  const write = (to: string, input: unknown) => {
    const bytes = decisionBytes(input as never);
    folders.get(to)!.set(createHash("sha256").update(bytes).digest("hex"), bytes);
  };
  const copy = (from: string, to: string) => folders.set(to, new Map(folders.get(from)));
  const find = (at: string) =>
    standing(
      [...folders.get(at)!].flatMap(([sha256, bytes]) => {
        const read = readDecision(bytes);
        return read.ok && decisionKeyCode(read.decision.key) === decisionKeyCode(key())
          ? [{ sha256, decision: read.decision }]
          : [];
      }),
    );
  const said = (at: string) => {
    const { inEffect } = find(at);
    return inEffect?.decision.kind === "value" ? inEffect.decision.value : null;
  };

  write(a!, value(0.3, { key: key(), label: "Window U-value", unit: "W/m2K" }));
  expect(new TextDecoder().decode([...folders.get(a!)!.values()][0])).not.toContain(a);

  copy(a!, b!);
  expect(said(b!)).toBe(0.3);
  write(
    b!,
    value(0.25, {
      key: key(),
      recordedAt: "2026-12-24T11:00:00.000Z",
      replaces: find(b!).replaces,
    }),
  );
  expect(find(b!)).toMatchObject({ contested: false, open: [{ decision: { value: 0.25 } }] });
  expect(said(a!)).toBe(0.3);

  copy(b!, c!);
  expect(said(c!)).toBe(0.25);
  const {
    value: _value,
    unit: _unit,
    ...bare
  } = value(0, {
    key: key(),
    recordedAt: "2026-12-24T12:00:00.000Z",
  });
  write(c!, { ...bare, kind: "withdrawal", replaces: find(c!).replaces });
  expect(find(c!)).toMatchObject({ contested: false, inEffect: null });
  expect(find(c!).open).toHaveLength(1);
  expect(said(b!)).toBe(0.25);
});

test("two instances of one linked model keep one entry each for the same element UniqueId", () => {
  const [here, there] = [linkedElement(link, duct), linkedElement(otherLink, duct)];
  const length = { value: 3.2, unit: "m", tolerance: 0.01 };
  const basis = { calc: "loads@1", inputs: [], covers: [there, here, there] };
  const read = readDecision(
    decisionBytes(
      value(25, { basis, fingerprints: { [here]: { length }, [there]: { length } } }) as never,
    ),
  );
  expect(read.ok && read.decision.kind === "value" && read.decision.basis?.covers).toEqual(
    [here, there].sort(),
  );
  expect(
    read.ok && read.decision.kind === "value" && Object.keys(read.decision.fingerprints ?? {}),
  ).toHaveLength(2);
  expect(decisionSchema.safeParse(value(25, { basis: { ...basis, covers: [duct] } })).success).toBe(
    false,
  );
});

test("both orders of a pair give one key, and one element is not a pair", () => {
  const [a, b] = [duct, other].map((key) =>
    decisionSubject({ keyKind: "UniqueId", key, sub: { port: 0 } }),
  ) as [never, never];
  const ruling = { product: "ducts", cell: "assumptions", ruling: "proximity" };
  const forward = decisionKey({ ...ruling, subject: a, pair: b });
  const backward = decisionKey({ ...ruling, subject: b, pair: a });
  expect(backward).toEqual(forward);
  expect(decisionKeyCode(backward)).toBe(decisionKeyCode(forward));
  expect(decisionKeyCode(decisionKey({ ...ruling, ruling: "join", subject: a, pair: b }))).not.toBe(
    decisionKeyCode(forward),
  );
  expect(decisionKeySchema.safeParse({ ...ruling, subject: b, pair: a }).success).toBe(false);
  expect(() => decisionKey({ ...ruling, subject: a, pair: a })).toThrow();
});

test("a cited region needs a page or a picture, and stays inside it", () => {
  const sha256 = "1".repeat(64);
  const region = { left: 0.1, top: 0.2, width: 0.3, height: 0.4 };
  const stored = (citation: object) =>
    decisionSchema.safeParse(value(25, { citations: [{ sha256, ...citation }] })).success;
  const { v, recordedBy, recordedAt, proposedBy, replaces, ...decision } = value(25);
  const sent = (citation: object) =>
    decisionsCommands["decisions.record"].input.safeParse({
      decision: { ...decision, citations: [citation] },
      saw: [],
    });
  expect(file(value(25, { citations: [{ sha256, page: 2, region }] })).decision).toMatchObject({
    citations: [{ sha256, page: 2, region }],
  });
  for (const place of [
    { page: 2 },
    { page: 2, mediaType: "application/pdf" },
    { mediaType: "image/png" },
  ]) {
    expect(stored({ ...place, region })).toBe(true);
    expect(sent({ sha256, ...place, region }).success).toBe(true);
  }
  expect(stored({ region })).toBe(false);
  expect(stored({ mediaType: "application/pdf", region })).toBe(false);

  for (const source of [{ sha256 }, { path: "sheet.png" }, { text: "words" }]) {
    expect(sent({ ...source, region }).success).toBe(true);
    const refused = sent({ ...source, mediaType: "text/plain", region });
    expect(refused.error?.issues).toMatchObject([
      { message: expect.stringContaining("needs a page, or a picture") },
    ]);
  }

  for (const edge of [
    { left: 0, top: 0, width: 1, height: 1 },
    { left: 0.7, top: 0.7, width: 0.3, height: 0.3 },
    { left: 0.9, top: 0, width: 0.1 + Number.EPSILON, height: 1 },
  ])
    expect(stored({ page: 1, region: edge })).toBe(true);
  for (const wrong of [
    { left: 0.8 },
    { top: 0.7 },
    { left: -0.1 },
    { width: 0 },
    { height: 0 },
    { width: 1.1, left: 0 },
    { left: 0.7 + 1e-6 },
    { width: undefined },
    { unit: "px" },
  ]) {
    expect(stored({ page: 1, region: { ...region, ...wrong } })).toBe(false);
    expect(sent({ sha256, page: 1, region: { ...region, ...wrong } }).success).toBe(false);
  }
});

test("canonical bytes ignore key order and set order, and the file reads back", () => {
  const [x, y] = ["1".repeat(64), "2".repeat(64)];
  const basis = {
    calc: "hydronic@3",
    covers: [otherS, ductS, otherS],
    inputs: [{ reading: "mep.system.members", values: { flow: { value: 1.2, unit: "L/s" } } }],
  };
  const written = value(25, {
    replaces: [y, x],
    basis,
    citations: [
      { sha256: x, page: 4 },
      { sha256: x, page: 9 },
    ],
  });
  for (const citations of [
    [],
    x,
    [{ sha256: "x" }],
    [{ sha256: x, page: 0 }],
    [{ sha256: x, path: "/a" }],
    [{ sha256: x, mediaType: "text/html\r\nx: y" }],
  ])
    expect(decisionSchema.safeParse(value(25, { citations })).success).toBe(false);
  expect(decisionSchema.safeParse(value(25, { citation: x })).success).toBe(false);
  const reordered = Object.fromEntries(
    Object.entries({
      ...written,
      replaces: [x, y, x],
      basis: { ...basis, covers: [ductS, otherS] },
    })
      .reverse()
      .map(([k, v]) => [k, v]),
  );
  const bytes = decisionBytes(written as never);
  expect(Buffer.from(decisionBytes(reordered as never)).equals(Buffer.from(bytes))).toBe(true);
  const read = readDecision(bytes);
  expect(read.ok && decisionBytes(read.decision)).toEqual(bytes);
  expect(read.ok && read.decision.kind === "value" && read.decision.basis?.covers).toEqual(
    [ductS, otherS].sort(),
  );
  expect(readDecision(bytes.slice(0, bytes.length - 9)).ok).toBe(false);
  expect(readDecision(new Uint8Array([0xff, 0xfe])).ok).toBe(false);
});

test("a withdrawal carries no value and must name what it withdraws", () => {
  const { value: _value, unit: _unit, ...bare } = value(25);
  const withdrawal = { ...bare, kind: "withdrawal", replaces: ["1".repeat(64)] };
  expect(decisionSchema.safeParse(withdrawal).success).toBe(true);
  expect(decisionSchema.safeParse({ ...withdrawal, value: 25 }).success).toBe(false);
  expect(decisionSchema.safeParse({ ...withdrawal, replaces: [] }).success).toBe(false);
  expect(decisionSchema.safeParse({ ...value(25), value: undefined }).success).toBe(false);
  expect(decisionSchema.safeParse(value(25, { recordedAt: "2026-12-24T10:00:00Z" })).success).toBe(
    false,
  );
  expect(
    decisionSchema.safeParse(value(25, { recordedAt: "2026-12-24T05:00:00.000-05:00" })).success,
  ).toBe(false);
});

test("two unreplaced values contest, the later is used, and a file naming both closes it", () => {
  const early = file(value(25));
  const late = file(value(32, { recordedAt: "2026-12-24T11:00:00.000Z" }));
  const contest = standing([early, late]);
  expect(contest.contested).toBe(true);
  expect(contest.inEffect).toBe(late);
  expect(contest.open).toEqual([late, early]);

  const tied = file(value(32, { why: "same instant" }));
  const tie = standing([early, tied]);
  expect(tie.inEffect).toBe(early.sha256 > tied.sha256 ? early : tied);

  const merge = file(
    value(32, { recordedAt: "2026-12-24T12:00:00.000Z", replaces: [late.sha256, early.sha256] }),
  );
  const closed = standing([merge, early, late]);
  expect(closed).toEqual({
    open: [merge],
    waiting: null,
    replaces: [merge.sha256],
    contested: false,
    inEffect: merge,
  });

  expect(standing([early, file(value(25, { why: "agreed" }))]).contested).toBe(false);

  const {
    value: _value,
    unit: _unit,
    ...bare
  } = value(0, {
    recordedAt: "2026-12-24T13:00:00.000Z",
  });
  const withdrawn = file({ ...bare, kind: "withdrawal", replaces: [merge.sha256] });
  expect(standing([merge, early, late, withdrawn])).toEqual({
    open: [withdrawn],
    waiting: null,
    replaces: [withdrawn.sha256],
    contested: false,
    inEffect: null,
  });
});

test("a new file replaces everything open, so a slow clock or an equal twin cannot hide it", () => {
  const early = file(value(25));
  const {
    value: _value,
    unit: _unit,
    ...bare
  } = value(0, {
    recordedAt: "2026-12-24T13:00:00.000Z",
  });
  const withdrawn = file({ ...bare, kind: "withdrawal", replaces: [early.sha256] });
  const behind = { recordedAt: "2026-12-24T09:00:00.000Z" };
  const before = standing([early, withdrawn]);
  expect(before).toMatchObject({ inEffect: null, replaces: [withdrawn.sha256] });
  const naive = file(value(32, behind));
  expect(standing([early, withdrawn, naive])).toMatchObject({ contested: true, inEffect: null });
  const recorded = file(value(32, { ...behind, replaces: before.replaces }));
  expect(standing([early, withdrawn, recorded])).toMatchObject({
    open: [recorded],
    contested: false,
    inEffect: recorded,
  });

  const twin = file(value(25, { why: "measured it too", recordedAt: "2026-12-24T10:30:00.000Z" }));
  const twins = standing([early, twin]);
  expect(twins).toMatchObject({ contested: false, inEffect: twin });
  expect(twins.replaces).toEqual([twin.sha256, early.sha256]);
  const onlyInEffect = file(value(40, { ...behind, replaces: [twins.inEffect!.sha256] }));
  expect(standing([early, twin, onlyInEffect])).toMatchObject({ contested: true, inEffect: early });
  const third = file(value(40, { ...behind, replaces: twins.replaces }));
  expect(standing([early, twin, third])).toMatchObject({
    open: [third],
    contested: false,
    inEffect: third,
  });
});

test("a reading that cannot be produced is can't-check, never unchanged", () => {
  const declaration = readingDeclarationSchema.parse({
    fields: { supply: { unit: "CFM", tolerance: 5 }, name: {} },
  });
  const recorded = { supply: { value: 420, unit: "CFM" }, name: { value: "Office 101" } };
  expect(checkReading(declaration, recorded, recorded)).toEqual({ state: "unchanged" });
  expect(
    checkReading(declaration, recorded, { ...recorded, supply: { value: 424, unit: "CFM" } }),
  ).toEqual({ state: "unchanged" });
  expect(
    checkReading(declaration, recorded, { ...recorded, supply: { value: 430, unit: "CFM" } }),
  ).toEqual({
    state: "changed",
    changes: [{ field: "supply", recorded: recorded.supply, current: { value: 430, unit: "CFM" } }],
  });
  expect(checkReading(declaration, recorded, null).state).toBe("cant-check");
  expect(checkReading(declaration, recorded, { name: recorded.name }).state).toBe("cant-check");
  expect(
    checkReading(declaration, recorded, { ...recorded, supply: { value: 198, unit: "L/s" } }).state,
  ).toBe("cant-check");
  expect(readingNameSchema.safeParse("mep.system.members").success).toBe(true);
  expect(readingNameSchema.safeParse("members").success).toBe(false);
});

test("a cell id names the write target, and edit metadata never takes a Page as an author", () => {
  const parameter = cellTargetSchema.parse({ at: "parameter", element: duct, parameter: "Flow" });
  const sameCell = cellTargetSchema.parse({ parameter: "Flow", element: duct, at: "parameter" });
  expect(cellTargetId(sameCell)).toBe(cellTargetId(parameter));
  const setting = { at: "setting", tier: "firm", owner: "ducts", path: ["maxFriction"] };
  expect(cellTargetId(cellTargetSchema.parse(setting))).not.toBe(cellTargetId(parameter));
  expect(
    cellTargetSchema.safeParse({ at: "parameter", element: "12345", parameter: "Flow" }).success,
  ).toBe(false);
  expect(cellTargetSchema.safeParse({ at: "binding", binding: "flow", row: "r1" }).success).toBe(
    false,
  );
  const meta = {
    proposedBy: { kind: "pea" },
    surface: { kind: "page", id: "sizing" },
    gestureId: "g1",
    target: parameter,
  };
  expect(editMetaSchema.safeParse({ ...meta, acceptedBy: kai }).success).toBe(true);
  expect(editMetaSchema.safeParse({ ...meta, proposedBy: { kind: "page" } }).success).toBe(false);
  expect(editMetaSchema.safeParse({ ...meta, proposedBy: "page" }).success).toBe(false);
});

test("a kind diffs a scalar by its own equality and a list row by row", () => {
  const mm: CellKind<number> = {
    display: (n) => `${n} mm`,
    parse: (text) => {
      const n = Number(text.replace(/\s*mm$/, ""));
      return Number.isFinite(n) ? { ok: true, value: n } : { ok: false, reason: "not a length" };
    },
    same: (a, b) => Math.abs(a - b) < 0.5,
  };
  type Row = { id: string; size: number };
  const sizes: CellKind<readonly Row[], Row> = {
    display: (rows) => `${rows.length} sizes`,
    parse: () => ({ ok: false, reason: "edit a row" }),
    same: (a, b) =>
      a.length === b.length &&
      a.every((row, i) => row.id === b[i]!.id && mm.same(row.size, b[i]!.size)),
    rows: {
      of: (rows) => rows,
      key: (row) => row.id,
      kind: {
        display: (row) => mm.display(row.size),
        parse: () => ({ ok: false, reason: "" }),
        same: (a, b) => mm.same(a.size, b.size),
      },
    },
  };
  expect(mm.parse("25 mm")).toEqual({ ok: true, value: 25 });
  expect(diffCell(mm, 25, 25.2)).toEqual([]);
  expect(diffCell(mm, 25, 32)).toEqual([{ path: [], before: "25 mm", after: "32 mm" }]);
  expect(diffCell(mm, undefined, 32)).toEqual([{ path: [], after: "32 mm" }]);
  expect(
    diffCell(
      sizes,
      [
        { id: "a", size: 25 },
        { id: "b", size: 32 },
      ],
      [
        { id: "b", size: 40 },
        { id: "c", size: 50 },
      ],
    ),
  ).toEqual([
    { path: ["a"], before: "25 mm" },
    { path: ["b"], before: "32 mm", after: "40 mm" },
    { path: ["c"], after: "50 mm" },
  ]);
  const [a, b] = [
    { id: "a", size: 25 },
    { id: "b", size: 32 },
  ];
  expect(diffCell(sizes, [a, b], [a, b])).toEqual([]);
  expect(diffCell(sizes, [a, b], [b, a])).toEqual([
    { path: [], before: "2 sizes", after: "2 sizes" },
  ]);
  expect(diffCell(sizes, [a, { id: "a", size: 32 }], [{ id: "a", size: 32 }])).toEqual([
    { path: [], before: "2 sizes", after: "1 sizes" },
  ]);
});
