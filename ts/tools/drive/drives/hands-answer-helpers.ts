import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { basename, join } from "node:path";
import { CHECKOUT, Failed, loadRun, sdkStateRoot, type Drive } from "../src/index.ts";

export const REVIT = "C:\\Program Files\\Autodesk\\Revit 2026\\Revit.exe";
export const TITLE = "Pe drive question";
export const HOST = { kind: "host" };
export const ASK = `using Autodesk.Revit.DB;
using Autodesk.Revit.UI;
using Autodesk.Revit.UI.Events;
var model = doc;
EventHandler<IdlingEventArgs>? once = null;
once = (_, _) => {
    app.Idling -= once;
    var ask = new TaskDialog("Pe drive question") {
        MainContent = "Which name does the project get?",
        CommonButtons = TaskDialogCommonButtons.Yes | TaskDialogCommonButtons.No | TaskDialogCommonButtons.Cancel,
        DefaultButton = TaskDialogResult.Yes,
        TitleAutoPrefix = false,
    };
    var answer = ask.Show();
    using var change = new Transaction(model, "Drive: answer");
    change.Start();
    model.ProjectInformation.Name = "answered " + answer;
    change.Commit();
};
app.Idling += once;
Result(new { asked = true });
`;
export const NAME = "Result(new { name = doc.ProjectInformation.Name });";

export interface DialogWindow {
  hwndHex: string;
  title: string;
  bodyText: string;
  className?: string;
  isModal?: boolean;
  buttons: Array<{ text: string }>;
  addin?: { ours?: boolean; name?: string; location?: string } | null;
}

export interface DialogReading {
  process: { pid: number; startTimeUtcTicks?: string };
  dialogs: DialogWindow[] | null;
  dialogsUnread?: unknown;
}

export interface MachineSessionRow {
  launchId: string;
  custody?: string;
  buildStamp?: string | null;
  lane?: string | null;
  sourceRoot?: string | null;
  installedRoot?: string | null;
  process?: { pid?: number } | null;
  products?: unknown[];
  dialogs?: DialogWindow[] | null;
}

export function titled(dialogs: readonly DialogWindow[] | null | undefined): DialogWindow[] {
  return (dialogs ?? []).filter((row) => row.title === TITLE);
}

export function userRecords(pid: number): string[] {
  const dir = join(process.env.LOCALAPPDATA || "", "Pe.Revit.Sdk", "sessions");
  if (!existsSync(dir)) return [];
  const matches: string[] = [];
  for (const name of readdirSync(dir)) {
    if (!name.startsWith("user-") || !name.endsWith(".session.json")) continue;
    const full = join(dir, name);
    try {
      const parsed = JSON.parse(readFileSync(full, "utf8").replace(/^\uFEFF/, "")) as {
        process?: { pid?: number };
      };
      if (parsed.process?.pid === pid) matches.push(full);
    } catch {
      continue;
    }
  }
  return matches;
}

export function copyUserRecords(d: Drive, pid: number): string[] {
  const root = sdkStateRoot(loadRun(d.run, d.checkout));
  if (!root) return [];
  const target = join(root, "sessions");
  mkdirSync(target, { recursive: true });
  const copied: string[] = [];
  for (const record of userRecords(pid)) {
    const dest = join(target, basename(record));
    copyFileSync(record, dest);
    copied.push(dest);
  }
  return copied;
}

function findFirstAddin(dir: string): string | null {
  if (!existsSync(dir)) return null;
  const stack = [dir];
  while (stack.length > 0) {
    const cur = stack.pop()!;
    for (const entry of readdirSync(cur, { withFileTypes: true })) {
      const full = join(cur, entry.name);
      if (entry.isDirectory()) stack.push(full);
      else if (entry.name.endsWith("_PeTools.addin")) return full;
    }
  }
  return null;
}

export function personStartsRevit(d: Drive): ChildProcess {
  const state = loadRun(d.run, d.checkout);
  const journal = join(d.root, "person");
  mkdirSync(journal, { recursive: true });
  const addinSrc = findFirstAddin(join(sdkStateRoot(state)!, "j"));
  if (!addinSrc) throw new Failed("Could not find *_PeTools.addin in run SDK state");
  copyFileSync(addinSrc, join(journal, "00_PeTools.addin"));
  writeFileSync(
    join(journal, "AddInsSettings.json"),
    '{"DisableAllAddIns":false,"AddInItemSettings":[]}',
    "utf8",
  );
  const script = join(journal, "journal.0000.txt");
  writeFileSync(script, "' Build: 2026\r\nDim Jrn\r\nSet Jrn = CrsJournalScript\r\n", "utf8");
  const env: NodeJS.ProcessEnv = { ...d.environment() };
  delete env.PE_REVIT_INTENT_DIR;
  delete env.PE_REVIT_STATE_ROOT;
  env.PE_REVIT_DISABLE_BADGE = "1";
  env.PE_REVIT_AUTO_AGENT = "1";
  env.PE_REVIT_LANE = "dev";
  env.PE_REVIT_SOURCE_ROOT = CHECKOUT;
  return spawn(REVIT, [script], { cwd: journal, env, stdio: "ignore" });
}

export async function endPerson(person: ChildProcess): Promise<void> {
  const pid = person.pid;
  person.kill();
  await new Promise((r) => setTimeout(r, 1500));
  if (pid) {
    for (const rec of userRecords(pid)) {
      try {
        unlinkSync(rec);
      } catch {
        continue;
      }
    }
  }
}

export function findCaptureFile(dir: string, sha: string): string | null {
  const stack = [dir];
  while (stack.length > 0) {
    const cur = stack.pop()!;
    for (const entry of readdirSync(cur, { withFileTypes: true })) {
      const full = join(cur, entry.name);
      if (entry.isDirectory()) stack.push(full);
      else if (entry.name.includes(sha)) return full;
    }
  }
  return null;
}

export function trustedAddins(): string[] {
  const res = spawnSync(
    "reg.exe",
    ["query", "HKCU\\Software\\Autodesk\\Revit\\Autodesk Revit 2026\\CodeSigning"],
    { encoding: "utf8" },
  );
  if (res.status !== 0) return [];
  const names: string[] = [];
  for (const line of (res.stdout || "").split(/\r?\n/)) {
    const m = /^\s+(\S+)\s+REG_/.exec(line);
    if (m?.[1]) names.push(m[1]);
  }
  return names.sort();
}
