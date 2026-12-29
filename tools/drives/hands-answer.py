"""Answer any Revit window: a real modal dialog in a Revit this run started and in one a person started, read, pressed and closed.

    python tools/drives/hands-answer.py [--prompt "Load Once" | --prompt "Always Load"] [--only-prompt]

`--prompt` adds an ordinary start, with no arguments, of the installed Pe.Tools while it is unsigned and untrusted: Revit stops at
"Security - Unsigned Add-In" before any session exists, and the drive presses the named button by pid. It then ends that Revit
without a clean exit, so Revit stores no trust and the prompt comes back next time. `--only-prompt` skips the other parts.
Needs a real, unlocked screen. The person's Revit is Revit.exe started directly, outside `pe-revit session start`, with this
checkout's add-in in its own journal folder, so the SDK lists it as user-owned. The drive ends only the process it started.
"""
import json, os, shutil, subprocess, sys, time; sys.path.insert(0, "tools")
from pathlib import Path
from urllib.parse import urlencode

import acceptance
from drive import Drive, Failed, own_document

PRESS = next((a for before, a in zip(sys.argv, sys.argv[1:]) if before == "--prompt"), None)
REVIT = r"C:\Program Files\Autodesk\Revit 2026\Revit.exe"
TITLE = "Pe drive question"
ASK = """using Autodesk.Revit.DB;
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
"""
NAME = "Result(new { name = doc.ProjectInformation.Name });"
HOST = {"kind": "host"}


def titled(dialogs):
    return [row for row in dialogs or [] if row["title"] == TITLE]


def census_row(d, pid):
    machine = d.request("POST", "/pe/reads/value", {"read": "host.resource", "args": {"kind": "machine"}})["body"]["value"]
    d.keep("last-machine-reading", machine, numbered=False)
    if machine["revit"]["sessions"] is None and (machine["legs"].get("sessions") or {}).get("error"):
        raise Failed(f"the census could not read sessions: {machine['legs']['sessions']['error']}")
    return next((listed["row"] for listed in machine["revit"]["sessions"] or [] if (listed["row"].get("process") or {}).get("pid") == pid), None)


def revit_clr():
    options = json.loads((Path(REVIT).parent / "RevitNET.runtimeconfig.json").read_text(encoding="utf-8"))["runtimeOptions"]
    return options["tfm"].removesuffix("-windows")


def build(who, row):
    print(f"ANSWER {who} runs the add-in build " + json.dumps({k: row.get(k) for k in ("buildStamp", "lane", "sourceRoot", "installedRoot")}), flush=True)


def reading(d, name, session):
    return d.http(name, "GET", f"/instances/readings?{urlencode({'read': 'dialogs', 'session': json.dumps(session)})}")


def second_reader(d, name, pid):
    return titled(d.sdk(name, "seat", "dialogs", "--pid", pid)["dialogs"])


def answered(d, who, model, pid, selection, answer, expect):
    d.script(f"{who}: raise the question", ASK, model)
    row = d.until(f"{who}: the Machine reading lists it", lambda: (r := census_row(d, pid)) and titled(r["dialogs"]) and r, 14)
    window = titled(row["dialogs"])[0]
    d.check(f"{who}: with its text and buttons", {"Yes", "No", "Cancel"} <= {b["text"] for b in window["buttons"]}
            and "Which name" in window["bodyText"], row)
    read = reading(d, f"{who}: the dialogs reading", selection)
    d.check(f"{who}: the reading has the same window", titled(read["dialogs"])[0]["hwndHex"] == window["hwndHex"], read)
    d.check(f"{who}: pe-revit sees it too", second_reader(d, f"{who}: pe-revit before", pid))
    receipt = d.act(f"{who}: answer {answer}", "instances.answer",
                    {"session": {"selection": selection, "process": read["process"]}, "hwnd": window["hwndHex"], **answer}, HOST)
    result = receipt["result"]
    d.check(f"{who}: the receipt says what it did", result["window"]["title"] == TITLE and result["disappeared"]
            and result["answer"] == ({"pressed": answer["press"]} if "press" in answer else {"closed": True})
            and not titled(result["remaining"]), result)
    d.check(f"{who}: pe-revit says it is gone", not second_reader(d, f"{who}: pe-revit after", pid))
    d.check(f"{who}: Revit took that branch", (name := d.script(f"{who}: the project's name", NAME, model)["name"]) == expect, name)


def registered(d, pid):
    """A person's Revit registers in this user's default SDK folder. The drive's Host watches its own, so it gets a copy of that one record."""
    for record in (Path(os.environ["LOCALAPPDATA"]) / "Pe.Revit.Sdk/sessions").glob("user-*.session.json"):
        if json.loads(record.read_text(encoding="utf-8"))["process"]["pid"] == pid:
            target = acceptance.sdk_state_root(acceptance.load(d.run)) / "sessions"
            target.mkdir(parents=True, exist_ok=True)
            shutil.copyfile(record, target / record.name)
            return True


def person_starts_revit(d):
    folder = d.root / "person"
    addin, journal = folder / "addin", folder / "journal"
    shutil.copytree(acceptance.CHECKOUT / f"dotnet/Pe.App/bin/Debug.R26/{revit_clr()}-windows", addin)
    journal.mkdir(parents=True)
    (journal / "AddInsSettings.json").write_text('{"DisableAllAddIns":false,"AddInItemSettings":[]}', encoding="utf-8")
    script = journal / "journal.0000.txt"
    script.write_text("' Build: 2026\r\nDim Jrn\r\nSet Jrn = CrsJournalScript\r\n", encoding="utf-8")
    manifest = next(addin.glob("*.addin")).read_text(encoding="utf-8")
    (journal / "00_PeTools.addin").write_text(
        manifest.replace("<Assembly>Pe.App.dll</Assembly>", f"<Assembly>{addin / 'Pe.App.dll'}</Assembly>"), encoding="utf-8")
    env = {k: v for k, v in d.environment().items() if k not in ("PE_REVIT_INTENT_DIR", "PE_REVIT_STATE_ROOT")} | {
        "PE_REVIT_DISABLE_BADGE": "1", "PE_REVIT_AUTO_AGENT": "1"}
    return subprocess.Popen([REVIT, str(script)], cwd=journal, env=env)


def build_addin(d):
    """A session start loads the add-in that is already built, so this checkout's own must be built first."""
    d.command("build the add-in", "dotnet", "build", acceptance.ADDIN, "-c", "Debug.R26", f"-p:PeRevitClr={revit_clr()}", "-v:q", "-nologo", limit=600)


def our_revit(d):
    session = d.active_session_id()
    model = d.document()
    own = {"id": session}
    first = reading(d, "windows of a quiet Revit", own)
    d.check("the reading names the process", first["process"]["pid"] and first["dialogsUnread"] is None, first)
    pid = first["process"]["pid"]
    build("our Revit", d.until("our Revit is in the census", lambda: census_row(d, pid), 100))
    answered(d, "our Revit", model, pid, own, {"press": "No"}, "answered No")
    answered(d, "our Revit, closed", model, pid, own, {"close": True}, "answered Cancel")
    d.http("a session that does not exist", "GET",
           f"/instances/readings?{urlencode({'read': 'dialogs', 'session': json.dumps({'id': 'no-such-session'})})}", status=503)


def persons_revit(d):
    person = person_starts_revit(d)
    try:
        by_pid = {"pid": person.pid}
        started = time.monotonic()
        d.until("the person's Revit registers with the SDK", lambda: registered(d, person.pid), 240)
        row = d.until("the person's Revit is listed", lambda: (r := census_row(d, person.pid)) and r["products"] and r, 100)
        d.keep("person-row", row)
        print(f"ANSWER the person's Revit connected after {time.monotonic() - started:.0f} s", flush=True)
        build("the person's Revit", row)
        d.check("it is a person's", row["custody"] == "observed", row)
        quiet = reading(d, "windows of the person's quiet Revit", by_pid)
        print("ANSWER modal windows of the person's quiet Revit " + json.dumps([[w["className"], w["title"]] for w in quiet["dialogs"] or [] if w["isModal"]]), flush=True)
        copy = d.root / "docs" / "person.rvt"
        shutil.copyfile(acceptance.load(d.run)["modelCopies"][0]["copy"], copy)
        d.sdk("open a model in it", "docs", "open", "--launch", row["launchId"], "--product-id", acceptance.PRODUCT_ID, "--path", copy, "--links", "allow", *acceptance.detach(str(copy)))
        names = {copy.name, "person", "person_detached"}
        theirs = d.until("the Host lists that model", lambda: own_document(d.sessions(), d.run, names, session_id=row["launchId"])[0], 90)
        theirs = theirs | {"target": {"kind": "document", "key": theirs["key"], "fence": theirs["fence"]}}
        answered(d, "a person's Revit", theirs, person.pid, by_pid, {"press": "No"}, "answered No")
        shot = d.http("capture the person's Revit", "POST", "/captures/revit-window", {"session": row["launchId"]})
        d.check("the capture is of that process", shot["capture"]["window"]["pid"] == person.pid, shot)
        sha = Path(shot["capture"]["url"]).stem
        shutil.copyfile(next(Path(acceptance.load(d.run)["home"]).rglob(f"*{sha}*")), d.path("the person's Revit", ".png"))
    finally:
        person.kill()
        person.wait(30)


def trusted():
    import winreg
    try:
        with winreg.OpenKey(winreg.HKEY_CURRENT_USER, r"Software\Autodesk\Revit\Autodesk Revit 2026\CodeSigning") as key:
            return sorted(winreg.EnumValue(key, i)[0] for i in range(winreg.QueryInfoKey(key)[1]))
    except FileNotFoundError:
        return []


def unsigned_prompt(d):
    before = trusted()
    env = dict(os.environ) | {"PE_REVIT_DISABLE_BADGE": "1"}
    person = subprocess.Popen([REVIT], env=env)
    try:
        by_pid = {"pid": person.pid}
        ask = lambda: d.request("GET", f"/instances/readings?{urlencode({'read': 'dialogs', 'session': json.dumps(by_pid)})}")["body"]
        seen = d.until("the prompt is up", lambda: (r := ask()) and any((w.get("addin") or {}).get("ours") for w in r.get("dialogs") or []) and r, 120)
        window = next(w for w in seen["dialogs"] if (w.get("addin") or {}).get("ours"))
        d.check("the reading names our add-in and its file", window["addin"]["name"] == "Pe.Tools"
                and window["addin"]["location"].endswith("Pe.App.dll") and PRESS in [b["text"] for b in window["buttons"]], seen)
        d.check("no session has connected", not (census_row(d, person.pid) or {}).get("products"), census_row(d, person.pid))
        receipt = d.act(f"press {PRESS}", "instances.answer", {
            "session": {"selection": by_pid, "process": seen["process"]}, "hwnd": window["hwndHex"], "press": PRESS}, HOST)
        d.check("the receipt says it was pressed and is gone", receipt["result"]["answer"] == {"pressed": PRESS}
                and receipt["result"]["disappeared"] and receipt["result"]["window"]["addin"]["ours"], receipt["result"])
        left = d.sdk("pe-revit after the press", "seat", "dialogs", "--pid", person.pid)["dialogs"]
        d.check("pe-revit says it is gone", window["hwndHex"].lower() not in [w["hwndHex"].lower() for w in left], left)
        d.until("that Revit registers with the SDK", lambda: registered(d, person.pid), 180)
        d.sdk("the SDK's sessions in the Host's folder", "session", "list")
        d.http("the Host's own session reading", "GET", "/instances/readings?read=sessions")
        row = d.until("the Machine reading lists it as connected", lambda: (r := census_row(d, person.pid)) and r["products"] and r, 100)
        build("the prompted Revit", row)
        d.check("as a person's Revit", row["custody"] == "observed", row)
    finally:
        person.kill()
        person.wait(30)
    d.check("Revit stored no trust", trusted() == before, {"before": before, "after": trusted()})


with Drive("hands-answer", needs="windows") as d:
    if "--only-prompt" in sys.argv:
        d.setup("--host-only")
    else:
        build_addin(d)
        d.setup()
        our_revit(d)
        persons_revit(d)
    if PRESS:
        unsigned_prompt(d)
