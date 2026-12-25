"""Open a model from the Desk the way a person does: does Revit do what the dialog's sentence says? (J-open)

    python tools/drives/open-review.py [<workshared 2026 alias>] [--session <name>]
    python tools/drives/open-review.py --year 2025 <sandbox cloud alias> <small 2025 alias> <2026 alias> [--session <name>]

The first opens a throwaway local file attached, asks for it again while it is open, and opens it detached. Opening its central is
central-writes.py's subject. The second opens a sandbox cloud model, keeping its unsynced work and synchronizing nothing, and asks
Revit 2025 for a file saved by 2026.
ANSWER lines carry what the page said. The files are listed as recent models in the run's own home, so this does not show that Revit itself
lists a file there.
"""
import json, shutil, sys; sys.path.insert(0, "tools")
from pathlib import Path

import acceptance
from drive import Drive

YEAR = next((a for before, a in zip(sys.argv, sys.argv[1:]) if before == "--year"), "2026")
NAMES = [a for before, a in zip(sys.argv, sys.argv[1:]) if not a.startswith("--") and before not in ("--session", "--year")]

with Drive(f"open-review-{YEAR}", needs=None if YEAR == "2026" else "windows") as d:
    d.check("the cloud model is a sandbox", YEAR == "2026" or len(NAMES) == 3 and NAMES[0].startswith("sandbox-"), NAMES)
    d.setup("--year", YEAR, *(["--all-addins"] if YEAR == "2025" else []), "--model", f"{'snowdon-26' if YEAR == '2026' else NAMES[1]}=A.rvt")
    d.serve_pages()
    d.document()
    session, host = f"acc-{d.run}", {"kind": "host"}

    def rows():
        return d.sdk("open models", "doc", "list", "--id", session)["documents"]

    def native(doc):
        return next(row for row in rows() if row["openId"] == doc["openId"])

    def document_command(name, command, doc, input):
        process = d.sdk("this Revit", "session", "list", "--id", session)["sessions"][0]["process"]
        d.act(name, command, {
            "session": {"selection": {"id": session}, "process": {k: process[k] for k in ("pid", "processStartUtc", "executable")}},
            "document": {k: doc[k] for k in ("key", "fence")}, **input}, doc)

    def close(name, doc):
        document_command(name, "instances.close", doc, {"unsaved": "discard"})
        d.until(f"{name}: it is closed", lambda: all(row["openId"] != doc["openId"] for row in rows()))

    def page(name, title, choice, *more):
        picture = d.path(name, ".png", len(d.steps) + 1)
        output = d.command(name, "node", "--import", "jiti/register", "tests/e2e/open-review-live.ts",
                           d.origin, f"Revit {YEAR} · {session}", title, choice, str(picture), *more, limit=1200, cwd=acceptance.CHECKOUT / "ts")
        said = json.loads(next(line for line in output.splitlines() if line.startswith("PAGE "))[5:])
        if choice != "list":
            print(f"ANSWER {name}, offered first: {said['first']['chosen']}. It says: {said['shown']['says']}", flush=True)
        return said

    def open_from_desk(name, title, choice):
        said = page(name, title, choice, "open")
        d.check(f"{name}: the page says Revit finished", "Revit finished the request" in said["ended"], said["ended"][-1500:])
        return said

    def file_cases():
        made = d.central(f"open{len(d.steps)}", NAMES[0] if NAMES else "project-f-26", locals=1)
        local, central = Path(made["locals"][0]["path"]), Path(made["central"])
        d.recent(local, central)
        close("close the local the setup opened", made["locals"][0])
        d.recent_listed(local)
        before = {"local": acceptance.sha256_file(local), "central": acceptance.sha256_file(central)}
        same = lambda which, path: d.check(f"the {which} file did not change", acceptance.sha256_file(path) == before[which])

        said = open_from_desk("open the local attached", local.stem, "Attached")
        d.check("it says it stays attached and keeps unsynced work", "stays attached to its central and keeps any work" in said["shown"]["says"], said["shown"])
        opened = d.document(local.name)
        row = native(opened)
        d.check("Revit has the local, attached to its central", not row["isDetached"] and acceptance.same_path(row["path"], str(local))
                and acceptance.same_path(row["centralPath"], str(central)), row)

        d.check("the Desk no longer offers the open file", not any(str(local) in row for row in page("the Desk with it open", central.stem, "list")["recents"]))
        again = {"source": str(local), "into": {"session": {"id": session}}, "copy": False}
        for command in ("instances.plan-open", "instances.open"):
            d.act(f"{command} while it is open", command, again, host, refused="is already open in")
        d.check("it is open once", sum(acceptance.same_path(row["path"], str(local)) for row in rows()) == 1)
        close("close the attached local", opened)
        same("local", local)
        same("central", central)

        said = open_from_desk("open the local detached", local.stem, "Detached")
        d.check("it says nothing can be synchronized back", said["shown"]["says"].startswith(f"Opens a detached copy of {local} in ")
                and "so nothing done there can be synchronized back" in said["shown"]["says"], said["shown"])
        opened = d.document(local.name)
        d.check("Revit has it detached", native(opened)["isDetached"], d.last)
        close("close the detached copy", opened)
        same("local", local)
        same("central", central)

    def cloud_and_newer_cases():
        entry = next(m for m in acceptance.model_catalog()["models"] if NAMES[0] in m["key"].split(", "))
        project, model = entry["path"]["value"].replace("\\", "/").removesuffix(".rvt").split("/")[-2:]
        newer = d.root / "docs" / f"{d.tag}newer.rvt"
        shutil.copyfile(acceptance.pick_models(["--model", NAMES[2]], "2026")[0][0], newer)
        kept = acceptance.sha256_file(newer)
        cloud = f"cld://US/{{{project}}}Sandbox/{{{model}}}Sandbox%20model.rvt"
        d.recent(newer, cloud)
        d.recent_listed(cloud)

        said = page("ask for a file from a newer Revit", newer.stem, "Attached", "open")
        print("ANSWER newer file, how it ended:", json.dumps([line for line in said["ended"].splitlines() if "Revit 2026" in line or "Nothing was" in line or "may have run" in line]), flush=True)
        d.check("nothing was opened", not any(newer.stem in (row["title"] or "") for row in rows()))
        d.check("the newer file did not change", acceptance.sha256_file(newer) == kept)
        d.check("the page says the file is from Revit 2026", "Revit 2026" in said["ended"] and "Revit finished the request" not in said["ended"], said["ended"][-1500:])

        page("read what discarding would do", "Sandbox model", "Discard unsynced work")
        had = {row["openId"] for row in rows()}
        said = open_from_desk("open the cloud model", "Sandbox model", "Keep unsynced work")
        d.check("keeping is offered first", said["first"]["chosen"] == "Keep unsynced work", said["first"])
        row = next(row for row in rows() if row["openId"] not in had)
        d.check("Revit has the cloud model", row["isCloud"] and not row["isDetached"], row)
        close("close the cloud model", d.document(row["title"]))

    file_cases() if YEAR == "2026" else cloud_and_newer_cases()
