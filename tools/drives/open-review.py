"""Open a model from the Desk the way a person does: does Revit do what the dialog's sentence says? (J-open)

    python tools/drives/open-review.py [<workshared 2026 alias>] [--session <name>]
    python tools/drives/open-review.py --year 2025 <sandbox cloud alias> <small 2025 alias> <2026 alias> [--session <name>]

The first makes a local of a central from Revit's template, or from the workshared model named, then opens it attached,
checks it when asked for again while open, and opens it detached. Opening its central is central-writes.py's subject.
The second opens a sandbox cloud model, keeping
its unsynced work and synchronizing nothing, and asks Revit 2025 for a file saved by 2026.
ANSWER lines carry what the page said. The files are listed as recent models in the run's own home, so this does not show that Revit itself
lists a file there.
"""
from contextlib import contextmanager
import json, shutil, sys; sys.path.insert(0, "tools")
from pathlib import Path

import acceptance, drive
from drive import Drive, Failed, short

YEAR = next((a for before, a in zip(sys.argv, sys.argv[1:]) if before == "--year"), "2026")
NAMES = [a for before, a in zip(sys.argv, sys.argv[1:]) if not a.startswith("--") and before not in ("--session", "--year", "--when-idle")]


class Parts:
    def __init__(self, d: Drive):
        self.d, self.results = d, {}

    def run(self, name: str, fn, *needs: str):
        if missing := [need for need in needs if self.results.get(need)]:
            self.results[name] = f"not run, because it needs {', '.join(missing)}"
            return print(f"NOT RUN {name}: it needs {', '.join(missing)}", flush=True)
        self.results[name] = "it did not end"
        try:
            value = fn()
        except Exception as error:
            if self.d.watch["back"] or self.d.watch["late"]:
                raise
            self.results[name] = short(str(error)) if isinstance(error, Failed) else self.d.between_steps(error, error.__traceback__)
            return print(f"PART FAILED {name}, going on with what does not need it", flush=True)
        self.results[name] = None
        print(f"PART PASSED {name}", flush=True)
        return value

    def finish(self) -> None:
        if failed := {name: why for name, why in self.results.items() if why}:
            raise Failed("\n  ".join(f"part {name}: {why}" for name, why in failed.items()))

with Drive(f"open-review-{YEAR}", needs=None if YEAR == "2026" else "windows") as d:
    d.check("the cloud model is a sandbox", YEAR == "2026" or len(NAMES) == 3 and NAMES[0].startswith("sandbox-"), NAMES)
    d.setup("--year", YEAR, *(["--all-addins"] if YEAR == "2025" else []), "--model", f"{'snowdon-26' if YEAR == '2026' else NAMES[1]}=A.rvt")
    d.serve_pages()
    d.document()
    session = drive.own_sessions(d.sessions(), d.run)[0]["sdkSessionId"]
    host = {"kind": "host"}

    def rows():
        return d.sdk("open models", "doc", "list", "--id", session)["documents"]

    def open_in_host():
        return [doc for row in drive.own_sessions(d.sessions(), d.run) for doc in row["openDocuments"] or []]

    def native(doc):
        found = next((row for row in rows() if row["openId"] == doc["openId"]), None)
        d.check(f"Revit lists {doc['title']}", found is not None, doc)
        return found

    def machine_open_ids():
        answer = d.request("POST", "/pe/reads/value", {"read": "host.resource", "args": {"kind": "machine"}})
        if answer["status"] != 200 or not isinstance(answer["body"], dict):
            return None
        sessions = ((answer["body"].get("value") or {}).get("revit") or {}).get("sessions") or []
        found = next((s for s in sessions if (s.get("row", {}).get("id") or "").lower() == session.lower()), None)
        if not found or found.get("documents") is None:
            return None
        return {doc["openId"] for doc in found["documents"] if doc.get("openId")}

    def wait_machine_has(name, open_id, present):
        d.until(
            name,
            lambda: (ids := machine_open_ids()) is not None and ((open_id in ids) if present else (open_id not in ids)),
            60,
        )

    def document_command(name, command, doc, input):
        process = d.sdk("this Revit", "session", "list", "--id", session)["sessions"][0]["process"]
        target = {"kind": "document", "key": doc["key"], "fence": doc["fence"]}
        d.act(name, command, {
            "session": {"selection": {"id": session}, "process": {k: process[k] for k in ("pid", "processStartUtc", "executable")}},
            "document": {k: doc[k] for k in ("key", "fence")}, **input}, target)

    def close(name, doc):
        document_command(name, "instances.close", doc, {"unsaved": "discard"})
        d.until(f"{name}: it is closed", lambda: all(row["openId"] != doc["openId"] for row in rows()))
        wait_machine_has(f"{name}: Host census clears it", doc["openId"], False)

    @contextmanager
    def isolated_open():
        kept = {row["openId"] for row in rows()}
        failed = False
        try:
            yield
        except BaseException:
            failed = True
            raise
        finally:
            try:
                for extra in [row for row in rows() if row["openId"] not in kept]:
                    host_doc = d.until(
                        f"find leftover {extra.get('title') or extra['openId']}",
                        lambda oid=extra["openId"]: next((doc for doc in open_in_host() if doc["openId"] == oid), None),
                        60,
                    )
                    close(f"close leftover {host_doc['title']}", host_doc)
            except BaseException:
                if not failed:
                    raise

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
        name = f"open{len(d.steps)}"
        if NAMES:
            made = d.central(name, NAMES[0], locals=1)
            local, central = Path(made["locals"][0]["path"]), Path(made["central"])
            opened = made["locals"][0]
        else:
            folder = d.root / "docs" / f"{d.tag}{name}"
            folder.mkdir()
            central, local = folder / "central.rvt", folder / "local.rvt"
            d.template_central(central, local)
            d.open_model("open the local for setup", local)
            opened = d.document(local.name)
        d.recent(local, central)
        close("close the local the setup opened", opened)
        d.recent_listed(local)
        d.recent_listed(central)
        before = {"local": acceptance.sha256_file(local), "central": acceptance.sha256_file(central)}
        same = lambda which, path: d.check(f"the {which} file did not change", acceptance.sha256_file(path) == before[which])

        def attached():
            with isolated_open():
                said = open_from_desk("open the local attached", local.stem, "Attached")
                d.check("attached is offered first", said["first"]["chosen"] == "Attached", said["first"])
                d.check(
                    "it says it stays attached and keeps unsynced work",
                    said["shown"]["says"].lower().startswith(f"opens {local} in ".lower())
                    and "stays attached to its central and keeps any work in it that was never synchronized" in said["shown"]["says"]
                    and "opens the central directly and makes no local copy" in said["shown"]["says"],
                    said["shown"],
                )
                opened = d.document(local.name)
                row = native(opened)
                d.check(
                    "Revit has the local, attached to its central",
                    not row["isDetached"]
                    and acceptance.same_path(row["path"], str(local))
                    and acceptance.same_path(row["centralPath"], str(central)),
                    row,
                )
                close("close the attached local", opened)
                same("local", local)
                same("central", central)

        def already_open():
            with isolated_open():
                d.open_model("open the local to test while open", local)
                opened = d.document(local.name)
                wait_machine_has("the Host census lists the open local", opened["openId"], True)
                listed = page("the Desk with it open", central.stem, "list")["recents"]
                d.check(
                    "the Desk no longer offers the open file",
                    any(str(central).lower() in row.lower() for row in listed)
                    and not any(str(local).lower() in row.lower() for row in listed),
                    listed,
                )
                again = {"source": str(local), "into": {"session": {"id": session}}, "copy": False}
                for command in ("instances.plan-open", "instances.open"):
                    d.act(f"{command} while it is open", command, again, host, refused="is already open in")
                d.check("it is open once", sum(acceptance.same_path(row["path"], str(local)) for row in rows()) == 1)
                close("close the open local", opened)
                same("local", local)
                same("central", central)

        def detached():
            with isolated_open():
                said = open_from_desk("open the local detached", local.stem, "Detached")
                d.check(
                    "it says nothing can be synchronized back",
                    said["shown"]["says"].lower().startswith(f"opens a detached copy of {local} in ".lower())
                    and "so nothing done there can be synchronized back and the file keeps any work in it that was never synchronized" in said["shown"]["says"],
                    said["shown"],
                )
                opened = d.document(local.name)
                row = native(opened)
                print(f"ANSWER the detached copy {json.dumps({key: row[key] for key in ('title', 'path', 'centralPath', 'isDetached')})}", flush=True)
                d.check("Revit has it detached, and not as the file itself", row["isDetached"] and not acceptance.same_path(row["path"], str(local)), row)
                close("close the detached copy", opened)
                same("local", local)
                same("central", central)

        parts = Parts(d)
        parts.run("attached", attached)
        parts.run("already-open", already_open)
        parts.run("detached", detached)
        parts.finish()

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
