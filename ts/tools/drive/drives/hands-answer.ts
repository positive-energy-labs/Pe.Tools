import { spawn } from "node:child_process";
import { copyFileSync } from "node:fs";
import { basename, extname, join } from "node:path";
import {
  detachArgs,
  Failed,
  loadRun,
  ownDocument,
  PRODUCT_ID,
  runDrive,
  type DocumentRow,
  type Drive,
} from "../src/index.ts";
import {
  ASK,
  copyUserRecords,
  endPerson,
  findCaptureFile,
  HOST,
  NAME,
  personStartsRevit,
  REVIT,
  TITLE,
  titled,
  trustedAddins,
  type DialogReading,
  type DialogWindow,
  type MachineSessionRow,
} from "./hands-answer-helpers.ts";

async function censusRow(d: Drive, pid: number): Promise<MachineSessionRow | null> {
  const answer = await d.request("POST", "/pe/reads/value", {
    read: "host.resource",
    args: { kind: "machine" },
  });
  if (answer.status !== 200) {
    if (!JSON.stringify(answer.body).includes("awaiting the current inventory")) {
      throw new Failed(
        `the Machine reading answered HTTP ${String(answer.status)}`,
        "",
        JSON.stringify(answer.body),
      );
    }
    process.stdout.write("ANSWER the Machine reading is still catching up\n");
    return null;
  }
  const machine = (
    answer.body as {
      value: {
        revit: { sessions: Array<{ row: MachineSessionRow }> | null };
        legs: { sessions?: { error?: string } };
      };
    }
  ).value;
  d.keep("last-machine-reading", machine, false);
  if (machine.revit.sessions === null && machine.legs.sessions?.error) {
    throw new Failed(`the census could not read sessions: ${machine.legs.sessions.error}`);
  }
  return (
    (machine.revit.sessions ?? []).find((listed) => listed.row.process?.pid === pid)?.row ?? null
  );
}

function logBuild(who: string, row: MachineSessionRow): void {
  const info = {
    buildStamp: row.buildStamp,
    lane: row.lane,
    sourceRoot: row.sourceRoot,
    installedRoot: row.installedRoot,
  };
  process.stdout.write(`ANSWER ${who} runs the add-in build ${JSON.stringify(info)}\n`);
}

function reading(d: Drive, name: string, session: Record<string, unknown>): Promise<DialogReading> {
  const query = new URLSearchParams({ read: "dialogs", session: JSON.stringify(session) });
  return d.http<DialogReading>(name, "GET", `/instances/readings?${query.toString()}`);
}

function secondReader(d: Drive, name: string, pid: number): Promise<DialogWindow[]> {
  return d.step(name, async (row) => {
    const res = await d.sdk().seatDialogs(pid);
    row.evidence = d.keep(name, res);
    return titled(res.dialogs);
  });
}

async function freshDoc(d: Drive, key: string): Promise<DocumentRow> {
  const all = await d.sessions();
  for (const s of all) {
    const hit = (s.openDocuments ?? []).find((doc) => doc.key === key);
    if (hit) return { ...hit, target: { kind: "document", key: hit.key, fence: hit.fence } };
  }
  throw new Failed(`Document ${key} is no longer listed by the Host`);
}

async function answered(
  d: Drive,
  who: string,
  model: DocumentRow,
  pid: number,
  selection: Record<string, unknown>,
  answer: { press?: string; close?: boolean },
  expectName: string,
): Promise<void> {
  await d.script(`${who}: raise the question`, ASK, await freshDoc(d, model.key));
  const row = await d.until(
    `${who}: the Machine reading lists it`,
    async () => {
      const r = await censusRow(d, pid);
      return r && titled(r.dialogs).length > 0 ? r : null;
    },
    75,
    { allowDialog: true },
  );
  const window = titled(row.dialogs)[0]!;
  const buttonTexts = new Set(window.buttons.map((b) => b.text));
  await d.check(
    `${who}: with its text and buttons`,
    buttonTexts.has("Yes") &&
      buttonTexts.has("No") &&
      buttonTexts.has("Cancel") &&
      window.bodyText.includes("Which name"),
    row,
  );
  const read = await reading(d, `${who}: the dialogs reading`, selection);
  await d.check(
    `${who}: the reading has the same window`,
    titled(read.dialogs)[0]?.hwndHex === window.hwndHex,
    read,
  );
  await d.check(
    `${who}: pe-revit sees it too`,
    (await secondReader(d, `${who}: pe-revit before`, pid)).length > 0,
  );
  const receipt = await d.act<{
    result: {
      window: { title: string };
      disappeared: boolean;
      answer: Record<string, unknown>;
      remaining: DialogWindow[];
    };
  }>(
    `${who}: answer ${JSON.stringify(answer)}`,
    "instances.answer",
    { session: { selection, process: read.process }, hwnd: window.hwndHex, ...answer },
    HOST,
  );
  const result = receipt.result;
  const expectedAnswer = "press" in answer ? { pressed: answer.press } : { closed: true };
  await d.check(
    `${who}: the receipt says what it did`,
    result.window.title === TITLE &&
      result.disappeared &&
      JSON.stringify(result.answer) === JSON.stringify(expectedAnswer) &&
      titled(result.remaining).length === 0,
    result,
  );
  await d.check(
    `${who}: pe-revit says it is gone`,
    (await secondReader(d, `${who}: pe-revit after`, pid)).length === 0,
  );
  const nameRes = await d.until<{ name: string }>(
    `${who}: the project's name`,
    async () => {
      const current = await freshDoc(d, model.key);
      const [, receipt] = await d.follow(
        "scripting.execute",
        {
          workspaceKey: "default",
          scriptContent: NAME,
          sourceName: "project-name.cs",
          timeoutSeconds: 60,
          rollback: false,
        },
        current,
      );
      if (receipt.state === "succeeded") {
        return (receipt.result as { data: { name: string } }).data;
      }
      if (String(receipt.error ?? "").includes("Expected fence for document")) return null;
      throw new Failed(
        `scripting.execute ${String(receipt.state)}: ${String(receipt.error ?? "")}`,
      );
    },
    30,
  );
  await d.check(`${who}: Revit took that branch`, nameRes.name === expectName, nameRes.name);
}

async function ourRevit(d: Drive): Promise<void> {
  const session = d.activeSessionId();
  const model = await d.document();
  const own = { id: session };
  const first = await reading(d, "windows of a quiet Revit", own);
  await d.check(
    "the reading names the process",
    Boolean(first.process.pid) && first.dialogsUnread === null,
    first,
  );
  const pid = first.process.pid;
  logBuild("our Revit", await d.until("our Revit is in the census", () => censusRow(d, pid), 100));
  await answered(d, "our Revit", model, pid, own, { press: "No" }, "answered No");
  await answered(d, "our Revit, closed", model, pid, own, { close: true }, "answered Cancel");
  const missingQuery = new URLSearchParams({
    read: "dialogs",
    session: JSON.stringify({ id: "no-such-session" }),
  });
  await d.http(
    "a session that does not exist",
    "GET",
    `/instances/readings?${missingQuery.toString()}`,
    undefined,
    { status: 503 },
  );
}

async function personsRevit(d: Drive): Promise<void> {
  const person = personStartsRevit(d);
  const pid = person.pid!;
  try {
    const byPid = { pid };
    const started = Date.now();
    await d.until(
      "the person's Revit registers with the SDK",
      () => {
        const copied = copyUserRecords(d, pid);
        return copied.length > 0 ? copied : null;
      },
      240,
    );
    const row = await d.until(
      "the person's Revit is listed",
      async () => {
        const r = await censusRow(d, pid);
        return r && r.products && r.products.length > 0 ? r : null;
      },
      100,
    );
    d.keep("person-row", row);
    process.stdout.write(
      `ANSWER the person's Revit connected after ${((Date.now() - started) / 1000).toFixed(0)} s\n`,
    );
    logBuild("the person's Revit", row);
    await d.check("it is a person's", row.custody === "observed", row);
    const quiet = await reading(d, "windows of the person's quiet Revit", byPid);
    const modals = (quiet.dialogs ?? [])
      .filter((w) => w.isModal)
      .map((w) => [w.className, w.title]);
    process.stdout.write(
      `ANSWER modal windows of the person's quiet Revit ${JSON.stringify(modals)}\n`,
    );
    const copy = join(d.root, "docs", "person.rvt");
    copyFileSync(loadRun(d.run, d.checkout).modelCopies[0]!.copy, copy);
    await d.sdkCli("open a model in it", [
      "docs",
      "open",
      "--launch",
      row.launchId,
      "--product-id",
      PRODUCT_ID,
      "--path",
      copy,
      "--links",
      "allow",
      ...detachArgs(copy),
    ]);
    const names = new Set([basename(copy).toLowerCase(), "person", "person_detached"]);
    const found = await d.until(
      "the Host lists that model",
      async () => {
        const [doc] = ownDocument(await d.sessions(), d.run, names, "", row.launchId, d.checkout);
        return doc;
      },
      90,
    );
    const theirs: DocumentRow = {
      ...found,
      target: { kind: "document", key: found.key, fence: found.fence },
    };
    await answered(d, "a person's Revit", theirs, pid, byPid, { press: "No" }, "answered No");
    const shot = await d.http<{ capture: { window: { pid: number }; url: string } }>(
      "capture the person's Revit",
      "POST",
      "/captures/revit-window",
      { session: row.launchId },
    );
    await d.check("the capture is of that process", shot.capture.window.pid === pid, shot);
    const sha = basename(shot.capture.url, extname(shot.capture.url));
    const capFile = findCaptureFile(loadRun(d.run, d.checkout).home, sha);
    if (capFile) copyFileSync(capFile, d.path("the person's Revit", ".png"));
  } finally {
    await endPerson(person);
  }
}

async function unsignedPrompt(d: Drive, pressButton: string): Promise<void> {
  const before = trustedAddins();
  const person = spawn(REVIT, [], {
    env: { ...process.env, PE_REVIT_DISABLE_BADGE: "1" },
    stdio: "ignore",
  });
  const pid = person.pid!;
  try {
    const byPid = { pid };
    const query = new URLSearchParams({ read: "dialogs", session: JSON.stringify(byPid) });
    const seen = await d.until<DialogReading>(
      "the prompt is up",
      async () => {
        const body = (await d.request("GET", `/instances/readings?${query.toString()}`))
          .body as DialogReading | null;
        return body?.dialogs?.some((w) => w.addin?.ours) ? body : null;
      },
      120,
    );
    const window = seen.dialogs!.find((w) => w.addin?.ours)!;
    await d.check(
      "the reading names our add-in and its file",
      window.addin?.name === "Pe.Tools" &&
        Boolean(window.addin?.location?.endsWith("Pe.App.dll")) &&
        window.buttons.some((b) => b.text === pressButton),
      seen,
    );
    const preRow = await censusRow(d, pid);
    await d.check(
      "no session has connected",
      !(preRow?.products && preRow.products.length > 0),
      preRow,
    );
    const receipt = await d.act<{
      result: {
        answer: Record<string, unknown>;
        disappeared: boolean;
        window: { addin?: { ours?: boolean } };
      };
    }>(
      `press ${pressButton}`,
      "instances.answer",
      {
        session: { selection: byPid, process: seen.process },
        hwnd: window.hwndHex,
        press: pressButton,
      },
      HOST,
    );
    await d.check(
      "the receipt says it was pressed and is gone",
      JSON.stringify(receipt.result.answer) === JSON.stringify({ pressed: pressButton }) &&
        receipt.result.disappeared &&
        Boolean(receipt.result.window.addin?.ours),
      receipt.result,
    );
    const left = (await d.sdk().seatDialogs(pid)).dialogs;
    await d.check(
      "pe-revit says it is gone",
      !left.some((w) => w.hwndHex.toLowerCase() === window.hwndHex.toLowerCase()),
      left,
    );
    await d.until(
      "that Revit registers with the SDK",
      () => {
        const copied = copyUserRecords(d, pid);
        return copied.length > 0 ? copied : null;
      },
      180,
    );
    await d.sdkCli("the SDK's sessions in the Host's folder", ["session", "list"]);
    await d.http("the Host's own session reading", "GET", "/instances/readings?read=sessions");
    const row = await d.until(
      "the Machine reading lists it as connected",
      async () => {
        const r = await censusRow(d, pid);
        return r && r.products && r.products.length > 0 ? r : null;
      },
      100,
    );
    logBuild("the prompted Revit", row);
    await d.check("as a person's Revit", row.custody === "observed", row);
  } finally {
    await endPerson(person);
  }
  await d.check(
    "Revit stored no trust",
    JSON.stringify(trustedAddins()) === JSON.stringify(before),
    { before, after: trustedAddins() },
  );
}

const needsDesktop = process.argv.includes("--prompt") || process.argv.includes("--only-prompt");

await runDrive(
  "hands-answer",
  async (d) => {
    const promptIdx = d.args.indexOf("--prompt");
    const pressButton = promptIdx >= 0 ? d.args[promptIdx + 1] : undefined;
    if (d.args.includes("--only-prompt")) {
      await d.setup("--host-only");
    } else {
      await d.setup();
      await ourRevit(d);
      await personsRevit(d);
    }
    if (pressButton) {
      await unsignedPrompt(d, pressButton);
    }
  },
  { needs: needsDesktop ? "windows" : "windows-desk" },
);
