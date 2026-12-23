"""Restart Revit through the Host: `keep` saves an unsaved edit, `discard` drops one, and Save and Close hold nothing back.

    python tools/drives/restart-keep-discard.py <revit-2026-model.rvt>
"""
import sys; sys.path.insert(0, "tools")
from pathlib import Path

import acceptance
from drive import Drive

READ = "Result(new { name = doc.ProjectInformation.Name, modified = doc.IsModified });"
WRITE = 'Transact("Dirty edit", () => doc.ProjectInformation.Name = (string)Input["name"]);'

with Drive("restart") as d:
    d.setup("--model", f"{sys.argv[1]}=A.rvt")
    session = f"acc-{d.run}"
    host = {"kind": "sdk-session", "selection": {"id": session}}
    copy = Path(acceptance.load(d.run)["docs"][0])

    def opened(name, old=None):
        """This Revit's identity and its document, once a process other than `old` has reopened the model."""
        def ready():
            row = d.request("POST", "/call", {"key": "bridge.sessions.list"})["body"]["sessions"]
            return next((r for r in row if r["processId"] != old and r["openDocuments"]), None)
        pid = d.until(f"{name}: Revit has the model", ready, 240)["processId"]
        row = d.sdk(f"{name}: session", "session", "list", "--id", session)["sessions"][0]
        d.check(f"{name}: one Revit", row["process"]["pid"] == pid, row["process"])
        process = {k: row["process"][k] for k in ("pid", "processStartUtc", "executable")}
        return {"session": {"selection": {"id": session}, "process": process}}, d.document(), row

    def edit(name, doc):
        d.script(f"edit to {name}", WRITE, doc, input={"name": name})
        expect(name, doc, modified=True)

    def expect(name, doc, modified=False):
        d.check(f"{name}, unsaved={modified}", d.script(f"read {name}", READ, doc) == {"name": name, "modified": modified}, d.last)

    first, doc, _ = opened("first")
    d.act("restart without a choice", "instances.restart", first, host, refused="keep")
    d.act("restart with a wrong choice", "instances.restart", first | {"unsaved": "drop"}, host, refused="keep")

    before = acceptance.sha256_file(copy)
    edit("KEEP", doc)
    d.check("the file is untouched while the edit is unsaved", acceptance.sha256_file(copy) == before)
    d.act("restart, keep", "instances.restart", first | {"unsaved": "keep"}, host)
    second, doc, _ = opened("second", first["session"]["process"]["pid"])
    d.check("keep saved the file", acceptance.sha256_file(copy) != before)
    expect("KEEP", doc)

    edit("DISCARD", doc)
    d.act("restart, discard", "instances.restart", second | {"unsaved": "discard"}, host)
    third, doc, row = opened("third", second["session"]["process"]["pid"])
    expect("KEEP", doc)

    lifetime = third | {"document": {k: doc[k] for k in ("key", "fence")}}
    edit("SAVE", doc)
    d.act("save", "instances.save", lifetime | {"to": {"kind": "self"}}, doc)
    expect("SAVE", doc)
    edit("DROP", doc)
    d.act("close, discard", "instances.close", lifetime | {"unsaved": "discard"}, doc)
    d.check("nothing is open", not d.sdk("documents", "doc", "list", "--id", session)["documents"], d.last)
    d.act("close again", "instances.close", lifetime | {"unsaved": "discard"}, doc, refused="open")
    # setup's custody record does not know a Revit the Host restarted, so stop it by its own receipt
    d.sdk("stop the restarted Revit", "session", "stop", "--id", session, "--unsaved", "discard",
          "--expect-session", row["receipt"]["receiptPath"])
