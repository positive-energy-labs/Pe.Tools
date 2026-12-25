"""Stop, Sync and dialogs in Settings > Revit, on a real workshared local: what each question lists, what each answer does.

    python tools/drives/session-a-stop-sync.py --session a [<workshared 2026 alias>] [--on <title>] [--local <title>] [--stop] [--dialogs | --dialog-waiting | --no-dialogs]

`--stop` ends with the page's "save and stop", so the shared Revit is gone after it. `--dialogs` runs only the dialog part,
`--dialog-waiting` runs only the in-script dialog-waiting checks, and `--no-dialogs` leaves dialogs out. `--on` uses the Revit the session left open as it is, with that model.
`--local` takes up a local an earlier try left open: saving a second central in one Revit once stopped on "Element Corrupted" (2026-12-24). The last answers name anything the
SDK did by itself. Nothing outside the run is read or written.
"""
import json, re, shutil, sqlite3, subprocess, sys, threading, time, uuid; sys.path.insert(0, "tools")
from contextlib import closing
from pathlib import Path
from urllib.parse import urlencode

import acceptance
from drive import Drive, Failed

ALIAS = next((a for before, a in zip(sys.argv, sys.argv[1:]) if not a.startswith("--") and before not in ("--session", "--on", "--local")), "project-f-26")
LOCAL = next((a for before, a in zip(sys.argv, sys.argv[1:]) if before == "--local"), None)
ON = next((a for before, a in zip(sys.argv, sys.argv[1:]) if before == "--on"), None)
EDIT = """using Autodesk.Revit.DB;
var info = doc.ProjectInformation;
var level = new FilteredElementCollector(doc).OfClass(typeof(Level)).Cast<Level>().OrderBy(l => l.Id.Value).First();
if (Input["name"] is { } name) Transact("Drive: project name", () => info.Name = name.ToString());
if (Input["level"] is { } text) Transact("Drive: level name", () => level.Name = text.ToString());
Result(new { modified = doc.IsModified });
"""
READ = """using Autodesk.Revit.DB;
var level = new FilteredElementCollector(doc).OfClass(typeof(Level)).Cast<Level>().OrderBy(l => l.Id.Value).First();
string Holds(Element e) => WorksharingUtils.GetCheckoutStatus(doc, e.Id).ToString();
Result(new { name = doc.ProjectInformation.Name, level = level.Name, holdsInfo = Holds(doc.ProjectInformation), holdsLevel = Holds(level), modified = doc.IsModified });
"""
DIALOG = """using System.Runtime.InteropServices;
[DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern int MessageBoxW(IntPtr owner, string text, string title, uint type);
var owner = app.MainWindowHandle;
System.Windows.Threading.Dispatcher.CurrentDispatcher.BeginInvoke(new Action(() => MessageBoxW(owner, "Nothing depends on this answer.", "Pe drive dialog", 0)));
Result(new { asked = true });
"""
DIALOG_ON_OPEN = """using System.Runtime.InteropServices;
[DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern int MessageBoxW(IntPtr owner, string text, string title, uint type);
var owner = app.MainWindowHandle;
var revit = app.Application;
EventHandler<Autodesk.Revit.DB.Events.DocumentOpeningEventArgs>? once = null;
once = (_, _) => { revit.DocumentOpening -= once; MessageBoxW(owner, "Nothing depends on this answer.", "Pe drive dialog", 0); };
revit.DocumentOpening += once;
Result(new { waiting = true });
"""
DIALOG_MSGBOX_IN_OP = """using System.Runtime.InteropServices;
[DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern int MessageBoxTimeoutW(IntPtr owner, string text, string title, uint type, ushort lang, uint ms);
var r = MessageBoxTimeoutW(app.MainWindowHandle, "Nothing depends on this answer.", "Pe drive dialog", 0, 0, 60000);
Result(new { kind = "MessageBoxTimeoutW", answer = r });
"""
TASKDIALOG_GUARD = """using System.Runtime.InteropServices;
using System.Threading;
using Autodesk.Revit.UI;
[DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern IntPtr FindWindowExW(IntPtr p, IntPtr a, string? c, string t);
[DllImport("user32.dll")] static extern uint GetWindowThreadProcessId(IntPtr h, out uint pid);
[DllImport("user32.dll")] static extern bool PostMessageW(IntPtr h, uint m, IntPtr w, IntPtr l);
var myPid = (uint)Environment.ProcessId;
using var guard = new Timer(_ => {
    for (var h = IntPtr.Zero; (h = FindWindowExW(IntPtr.Zero, h, null, "Pe drive dialog")) != IntPtr.Zero; ) {
        GetWindowThreadProcessId(h, out var p);
        if (p == myPid) PostMessageW(h, 0x0010, IntPtr.Zero, IntPtr.Zero);
    }
}, null, 60000, Timeout.Infinite);
try { BODY } finally { guard.Dispose(); }
"""
DIALOG_TASK_ID_IN_OP = TASKDIALOG_GUARD.replace("BODY", """var td = new TaskDialog("Pe drive dialog") { Id = "Pe_Drive_Dialog", MainContent = "Nothing depends on this answer." }; Result(new { kind = "TaskDialog(Id)", answer = td.Show().ToString() });""")
DIALOG_TASK_NO_ID_IN_OP = TASKDIALOG_GUARD.replace("BODY", """var r = TaskDialog.Show("Pe drive dialog", "Nothing depends on this answer."); Result(new { kind = "TaskDialog.Show(no-id)", answer = r.ToString() });""")


def answer(what, value):
    print(f"ANSWER {what} {json.dumps(value)}", flush=True)


with Drive("stop-sync", needs="windows") as d:
    only_waiting = "--dialog-waiting" in sys.argv
    only_dialogs = "--dialogs" in sys.argv or only_waiting
    if not (ON and d.reused):
        d.setup("--year", "2026", "--model", "snowdon-26=A.rvt")
    if not only_dialogs or only_waiting:
        d.serve_pages()
    model, session = d.document(ON, limit=180), f"acc-{d.run}"
    host = {"kind": "sdk-session", "selection": {"id": session}}

    def page(name, verb, *commit):
        picture = d.path(name, ".png", len(d.steps) + 1)
        output = d.command(name, "node", "--import", "jiti/register", "tests/e2e/revit-settings-page.ts",
                           d.origin, session, verb, str(picture), *commit, limit=900, cwd=acceptance.CHECKOUT / "ts")
        return json.loads(next(line for line in output.splitlines() if line.startswith("PAGE "))[5:])

    def lifetime():
        row = d.sdk("this Revit", "session", "list", "--id", session)["sessions"][0]
        return {"session": {"selection": {"id": session}, "process": {k: row["process"][k] for k in ("pid", "processStartUtc", "executable")}}}

    revit, late = lifetime(), None
    if not only_dialogs:
        local = d.document(f"{LOCAL}.rvt") if LOCAL else d.central(f"stop{len(d.steps)}", ALIAS, locals=1)["locals"][0]
        central = Path(local["path"]).with_name(f"{Path(local['path']).stem.removesuffix('-local-1')}.rvt")
        title = Path(local["path"]).stem
        saved_central = acceptance.sha256_file(central)

        raw = d.sdk("this Revit with its lineage events", "session", "list", "--id", session)["sessions"][0]
        d.check("this Revit opened a model detached", "detach" in json.dumps(raw).lower(), raw)
        seen = page("open Revits", "census")
        answer("census", seen)
        mine = next((row for row in seen["revits"] if session in row["text"]), None)
        d.check("Settings lists this Revit", mine, seen["revits"])
        d.check("it offers Stop, Sync and Restart", all(any(verb in button.lower() for button in mine["buttons"]) for verb in ("stop", "sync", "restart")), mine)
        open_titles = {row["title"] for row in d.sdk("open models", "doc", "list", "--id", session)["documents"]}
        boards = {row["label"].removeprefix("Board: "): row["on"] for row in seen["boards"]}
        d.check("the Desk shows every open model", all(any(title.removesuffix(".rvt") in board for board in boards) for title in open_titles), {"open": sorted(open_titles), "desk": boards})

        saved, unsaved = (f"DRIVE {state} {time.strftime('%H%M%S')}" for state in ("SAVED", "UNSAVED"))  # the same name again would be no edit
        d.script("edit the project name", EDIT, local, input={"name": saved})
        d.act("save the local", "instances.save", revit | {"document": {k: local[k] for k in ("key", "fence")}, "to": {"kind": "self"}}, local)
        d.script("rename a level", EDIT, local, input={"level": unsaved})
        asked = page("stop question", "stop")["asked"]
        answer("stop", asked)
        line = next((row for row in asked.splitlines() if title in row), "")
        d.check("Stop lists both states of the local", "unsaved edits" in line and "saved here, not synced" in line, asked)
        d.check("Stop says it never syncs", "Stop never syncs" in asked, asked)
        d.check("a cancelled Stop left Revit alone", d.script("still open", READ, local)["modified"], d.last)

        before = d.script("what Revit holds before the sync", READ, local)
        sync = page("sync question", "sync")["asked"]
        answer("sync", sync)
        d.check("Sync names unsaved and unsynced edits", "unsaved edits, saved first" in sync and "not synced yet" in sync, sync)
        # Only a cloud model keeps the central it last synced, so only there can the page name what changed (the SDK's Holdings.cs).
        d.check("Sync counts what this Revit holds and says it cannot tell what changed", re.search(r"You hold \d+ elements that Revit can’t compare with the last sync", sync), sync)
        d.check("Revit holds both", {before["holdsInfo"], before["holdsLevel"]} == {"OwnedByCurrentUser"}, before)
        ended = page("sync", "sync", "sync with central")
        d.check("the page says it synced", "Synced with central." in ended["ended"], ended["ended"][-1500:])
        after = d.script("what Revit holds after the sync", READ, local)
        d.check("the sync kept what it held", {after["holdsInfo"], after["holdsLevel"]} == {"OwnedByCurrentUser"} and not after["modified"], after)
        synced_central = acceptance.sha256_file(central)
        d.check("central changed", synced_central != saved_central)
        copy = central.with_name(f"{central.stem}-read.rvt")
        shutil.copyfile(central, copy)
        d.open_model("open a copy of central", copy, "--detach")
        seen = d.document(copy.name)
        d.check("central has both edits", {k: d.script("read central", READ.replace("Holds(doc.ProjectInformation)", '""').replace("Holds(level)", '""'), seen)[k]
                for k in ("name", "level")} == {"name": saved, "level": unsaved}, d.last)
        d.recent(copy)
        d.sdk("close the copy", "doc", "close", "--id", session, "--doc", seen["openId"], "--unsaved", "discard")
        d.recent_listed(copy)
        for kind in ({"kind": "machine"}, {"kind": "sdk", "read": "recents"}):
            began = time.monotonic()
            read = d.http(f"the Host reads {kind.get('read', kind['kind'])}", "POST", "/pe/reads/value", {"read": "host.resource", "args": kind})
            answer(f"Host reading {kind}", {"seconds": round(time.monotonic() - began, 1), "bytes": len(json.dumps(read)), "keys": sorted(read["value"] or {})[:12]})
        try:
            page("recent models", "recents")
        except Failed as failure:
            late = failure  # the rest does not depend on it, so it fails the drive only at the end
            answer("the Desk shows no recent models", str(failure)[:200])

    def windows(name):
        query = urlencode({"read": "dialogs", "session": json.dumps({"id": session})})
        answered = d.http(name, "GET", f"/instances/readings?{query}")
        return [w for w in answered["result"]["windows"] or [] if w["title"] == "Pe drive dialog"]

    def dismiss(name, window, **expect):
        return d.act(name, "instances.dialogs", revit | {"hwnd": window["handle"]}, host, **expect)

    def raised(name):
        d.script(name, DIALOG, model)
        return d.until(f"{name}: listed", lambda: windows(f"{name}: windows"), 30)[0]

    if "--no-dialogs" not in sys.argv and not only_waiting:
        first = raised("open a dialog")
        dismiss("dismiss it", first)
        d.check("the dialog closed", not windows("dialogs after"), d.last)
        status = d.sdk("seat after the dismissal", "seat", "status")
        answer("seat", status)
        d.check("no lease is left", not status.get("lease"), status)
        d.check("Revit answers again", d.script("after the dialog", "Result(new { ok = true });", model)["ok"])

        second = raised("open another dialog")
        lease = d.sdk("lease the seat as driver", "seat", "acquire", "--actor", "driver", "--hwnd", second["handle"], "--pid", revit["session"]["process"]["pid"])
        try:
            d.check("driver has the seat", lease.get("status") == "acquired" and lease.get("leaseId"), {k: lease.get(k) for k in ("status", "code", "detail")})
            dismiss("dismiss while driver has the seat", second, refused="driver")
            answer("refusal", d.last.get("problem") or d.last.get("body") or d.last.get("error") or d.last.get("message"))
            d.check("the dialog is still open", windows("dialogs while leased"), d.last)
        finally:
            if lease.get("leaseId"):
                d.sdk("release the seat", "seat", "release", "--lease", lease["leaseId"])
        dismiss("dismiss after the release", windows("dialogs after the release")[0])
        d.check("the second dialog closed", not windows("dialogs after the second"), d.last)

        asking = d.root / "docs" / f"asks-on-open-{len(d.steps)}.rvt"
        shutil.copyfile(acceptance.load(d.run)["modelCopies"][0]["source"], asking)
        d.script("ask at the next open", DIALOG_ON_OPEN, model)
        opened = []
        opening = threading.Thread(target=lambda: opened.append(subprocess.run(
            [sys.executable, "tools/acceptance.py", "sdk", d.run, f"open-that-asks-{len(d.steps)}", "doc", "open", str(asking), "--id", session,
             "--year", "2026", *acceptance.detach(str(asking))], cwd=acceptance.CHECKOUT, capture_output=True, text=True, timeout=600)))
        opening.start()
        d.until("our own open shows a dialog", lambda: windows("dialogs during the open"), 90)
        time.sleep(35)
        asks = windows("dialogs 35 s later")
        answer("dialog 35 s into our own open", "still open" if asks else "closed by itself")
        if asks:
            dismiss("dismiss the dialog of our own open", asks[0])
        opening.join(300)
        d.check("the open ended", opened and opened[0].returncode == 0, opened and (opened[0].stdout + opened[0].stderr)[-1500:])
        d.check("no dialog is left", not windows("dialogs at the end"), d.last)

    def do_script(code, *, page_caller=False, limit=25):
        action_id = str(uuid.uuid4())
        body = {"id": action_id, "key": "op:scripting.execute", "target": model["target"],
                "input": {"workspaceKey": "default", "scriptContent": code, "timeoutSeconds": 90}}
        headers = {"x-pe-page": "drive"} if page_caller else {}
        try:
            res = acceptance.http(acceptance.load(d.run), "cli", "POST", "/pe/do",
                                  json.dumps(body).encode(), timeout=limit, headers=headers)
            return action_id, res["body"]
        except OSError as err:
            return action_id, {"timedOut": str(err)}

    def action_state(action_id):
        res = d.request("POST", "/pe/do", {"key": "op:action.read", "input": {"id": action_id}})
        return ((res.get("body") or {}).get("result") or {}).get("receipt") or res.get("body")

    def poll_windows():
        query = urlencode({"read": "dialogs", "session": json.dumps({"id": session})})
        answered = d.request("GET", f"/instances/readings?{query}")["body"]
        return [w for w in ((answered.get("result") or {}).get("windows") or []) if w["title"] == "Pe drive dialog"]

    def check_in_op_dialog(label, code, *, page_caller):
        box = []
        t = threading.Thread(target=lambda: box.append(do_script(code, page_caller=page_caller, limit=20)))
        t.start()
        deadline, shown = time.monotonic() + 12, []
        while t.is_alive() and time.monotonic() < deadline and not shown:
            shown = poll_windows()
            if not shown:
                time.sleep(0.5)
        if not shown:
            t.join(25)
            answer(f"in-op {label}", {"waited": False, "suppressDialogs": page_caller, "reply": box[0][1] if box else None})
            return
        time.sleep(6)
        t.join(15)
        seen = page(f"{label} page", "census") if acceptance.load(d.run).get("t3Port") else None
        row = next((r for r in (seen or {}).get("revits", []) if session in r["text"]), None)
        second_id, second_reply = do_script("Result(new { second = true });", page_caller=page_caller, limit=10)
        answer(f"in-op {label}", {
            "waited": True, "suppressDialogs": page_caller,
            "page": row["text"] if row else None,
            "runningReply": box[0][1] if box else "still waiting",
            "queuedReply": second_reply,
        })
        if cur := poll_windows():
            dismiss(f"{label}: dismiss", cur[0])
        t.join(30)
        first_id = box[0][0] if box else None
        if first_id:
            d.until(f"{label}: first settled", lambda: action_state(first_id).get("state") != "running", 30)
        d.until(f"{label}: second settled", lambda: action_state(second_id).get("state") != "running", 30)
        answer(f"in-op {label} settled", {"first": first_id and action_state(first_id).get("state"),
                                          "second": action_state(second_id).get("state")})

    if "--no-dialogs" not in sys.argv:
        check_in_op_dialog("human-TaskDialog-Id", DIALOG_TASK_ID_IN_OP, page_caller=False)
        check_in_op_dialog("page-MessageBoxW", DIALOG_MSGBOX_IN_OP, page_caller=True)
        check_in_op_dialog("page-TaskDialog-Id", DIALOG_TASK_ID_IN_OP, page_caller=True)
        check_in_op_dialog("page-TaskDialog-no-Id", DIALOG_TASK_NO_ID_IN_OP, page_caller=True)

    if "--stop" in sys.argv:
        d.script("edit once more", EDIT, local, input={"name": f"DRIVE LOCAL ONLY {len(d.steps)}"})
        kept, pid = acceptance.sha256_file(Path(local["path"])), revit["session"]["process"]["pid"]
        ended = page("save and stop", "stop", "save and stop")
        answer("save and stop", ended["ended"][-600:])
        d.until("Revit ended", lambda: not acceptance.pid_alive(pid), 120)
        d.check("central did not change", acceptance.sha256_file(central) == synced_central)
        d.check("the local file has the edit", acceptance.sha256_file(Path(local["path"])) != kept)
        d.command("restart the Host with Revit closed", "python", "tools/acceptance.py", "host", d.run, limit=1200)
        found = []
        for file in Path(acceptance.load(d.run)["home"]).rglob("pe.db"):
            with closing(sqlite3.connect(f"file:{file.as_posix()}?mode=ro", uri=True)) as db:
                for (table,) in db.execute("select name from sqlite_master where type='table'").fetchall():
                    found += [bool(row) for row in db.execute(f'select * from "{table}"').fetchall()
                              if "last-person" in map(str, row) and any("identity" in str(c) for c in row)]
        d.check("the sign-in is remembered", found, "no identity/last-person row in any pe.db")
    if not only_dialogs:
        d.check("the Desk lists recent models", late is None, str(late))
