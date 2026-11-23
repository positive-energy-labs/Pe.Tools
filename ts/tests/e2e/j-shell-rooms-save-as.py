"""Drive two Save As hops after products/rooms/web/journeys/j-shell-rooms-stage.ts.

Run from the checkout with the acceptance run name. Pass B only to resume
after the first hop's receipts have been checked.
"""

import json
import pathlib
import sys
import threading
import time
import urllib.parse
import urllib.request

sys.path.insert(0, str(pathlib.Path(__file__).resolve().parents[3] / "tools"))
import acceptance as accept

run = sys.argv[1]
state = accept.load(run)
result_dir = accept.run_dir(run) / "ev"
session = f"acc-{run}"
assert state["sessions"] == [session]
doc_dir = accept.run_dir(run) / "docs"
home = pathlib.Path(state["home"]) / ".local-state" / "state"


def write(name, value):
    (result_dir / (name + ".json")).write_text(json.dumps(value, indent=2), encoding="utf8")


def native(name, *args):
    result = accept.sdk(run, name, [*args, "--id", session])
    assert accept.sdk_ok(result), name
    return result["result"]


def work(key):
    want = "rooms/document:" + key
    records = []
    for path in (home / "Work").glob("*.json"):
        data = json.loads(path.read_text(encoding="utf8"))
        if data.get("targetKey") == want:
            records.append(data)
    assert len(records) <= 1, want
    return records[0] if records else None


def targets(places):
    for tab in places.get("places", []):
        if tab.get("route") == "rooms":
            key = urllib.parse.parse_qs(urllib.parse.urlsplit(tab["link"]).query).get("target", [None])[0]
            yield tab["id"], key


def document(rows, name):
    matches = [row for row in rows if row["title"] == name]
    assert len(matches) == 1, name
    row = matches[0]
    assert pathlib.Path(row["path"]).resolve() == (doc_dir / (name + ".rvt")).resolve()
    return row


service = accept.service(state)
assert service and service["pid"] == state["host"]["pid"]
accept.refuse_owner(state, service["pid"], service["port"])
url = f"http://127.0.0.1:{service['port']}/pe/resources?" + urllib.parse.urlencode(
    {"keys": json.dumps([{"kind": "shell"}])}
)
request = urllib.request.Request(url, headers={"x-pe-service-token": service["token"]})
frames = []
errors = []


def watch():
    try:
        with urllib.request.urlopen(request, timeout=25) as response:
            for line in response:
                if not line.startswith(b"data:"):
                    continue
                packet = json.loads(line[5:])
                if packet.get("kind") == "snapshot" and "frames" in packet.get("value", {}):
                    frames.append(packet["value"])
    except Exception as error:
        errors.append(error)


threading.Thread(target=watch, daemon=True).start()


def until(check, label, seconds=35):
    deadline = time.monotonic() + seconds
    while time.monotonic() < deadline:
        value = check()
        if value:
            return value
        if errors:
            raise RuntimeError(label) from errors[0]
        time.sleep(0.25)
    raise TimeoutError(label)


def first_inventory(key, since=0):
    for frame in frames[since:]:
        if any(
            row.get("key") == key
            for domain in frame["frames"]
            if domain["domain"] == "Inventory"
            for row in domain["outcome"].get("value", {}).get("documents", [])
        ):
            return frame
    return None


start_title = sys.argv[2] if len(sys.argv) > 2 else "A"
assert start_title in ("A", "B")
before = document(native(f"j1-resume-{start_title.lower()}", "doc", "list")["documents"], start_title)
def staged_work():
    record = work(before["key"])
    intent = (record or {}).get("value", {}).get("doc", {}).get("writeIntent", {})
    return record if intent.get("rooms.partition", {}).get("edit", {}).get("value", {}).get("view") else None


original = until(staged_work, "staged Rooms partition intent", seconds=30)
places_path = home / "places.json"
places = json.loads(places_path.read_text(encoding="utf8"))
place_ids = [tab for tab, key in targets(places) if key == before["key"]]
assert len(place_ids) == 1, list(targets(places))
place_id = place_ids[0]
write(f"j1-start-state-{start_title.lower()}", {"native": before, "work": original, "places": places})
until(lambda: first_inventory(before["key"]), "initial owned inventory")


def assert_place_history(key, first, end=None):
    for packet in frames[:]:
        sequence = packet["sequence"]
        if sequence < first or (end is not None and sequence >= end):
            continue
        for frame in packet["frames"]:
            if frame["domain"] == "Places":
                actual = dict(targets(frame["outcome"]["value"])).get(place_id)
                assert actual == key, f"Place {place_id} at cut {sequence}: expected {key}, got {actual}"


first_cut = None
try:
    for title in (("B", "C") if start_title == "A" else ("C",)):
        destination = doc_dir / (title + ".rvt")
        assert not destination.exists()
        start = len(frames)
        native(f"j1-save-{title}", "doc", "save", "--doc", before["openId"], "--out", str(destination))
        after = document(native(f"j1-native-{title.lower()}", "doc", "list")["documents"], title)
        assert after["openId"] == before["openId"] and after["key"] != before["key"]
        assert after["fence"]["KeyEpoch"] == before["fence"]["KeyEpoch"] + 1
        commit = until(lambda: first_inventory(after["key"], start), "first post-Save-As Inventory")
        cut = {domain["domain"]: domain for domain in commit["frames"]}
        write(f"j1-cut-{title.lower()}", commit)
        assert "Places" in cut, "The first post-Save-As Inventory arrived without Places"
        assert cut["Inventory"]["vector"] == cut["Places"]["vector"]
        assert dict(targets(cut["Places"]["outcome"]["value"]))[place_id] == after["key"]
        if first_cut is not None:
            assert_place_history(before["key"], first_cut, commit["sequence"])
        first_cut = commit["sequence"]
        moved = work(after["key"])
        assert moved and moved["value"]["doc"] == original["value"]["doc"], "Staged Work changed"
        assert not work(before["key"]), "Old key still owns Work"
        write(f"j1-work-{title.lower()}", moved)
        print(f"{before['title']} to {title}: Inventory and Places published together and staged Work was preserved", flush=True)
        before = after
    assert_place_history(before["key"], first_cut)
    persisted = json.loads(places_path.read_text(encoding="utf8"))
    assert dict(targets(persisted)).get(place_id) == before["key"]
    write(f"j1-places-after-{before['title'].lower()}", persisted)
finally:
    write(f"j1-shell-cuts-{start_title.lower()}", frames)
