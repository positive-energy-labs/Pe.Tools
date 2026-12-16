"""Offline check of the harness's pure parts (decode, census, accuracy). No Revit: python tools/space-proof/selftest.py"""
import json, struct, sys
from pathlib import Path
sys.path.insert(0, str(Path(__file__).parent))
import run

def el(i, rep, focus=False, link=None, **kw):
    return {"handle": {"elementId": i, "linkInstanceId": link, "category": "Generic Models"}, "focus": focus, "representation": rep, **kw}

def bounds(i, **kw):
    return el(i, "oriented-box", orientedBox={"frame": "bounds"}, **kw)

meta = {"format": "space-scene-v6", "elements": [el(1, "mesh", True), bounds(2), bounds(3), bounds(4, link=9), el(5, "run", run={"start": [5, 0, 0], "end": [0, 0, 0]}), bounds(6),
        el(7, "oriented-box", orientedBox={"frame": "symbol", "axisX": [0.7071, 0.7071, 0], "axisY": [-0.7071, 0.7071, 0], "axisZ": [0, 0, 1]}),
        el(8, "oriented-box", orientedBox={"frame": "symbol", "axisX": [1, 0, 0], "axisY": [0, 1, 0], "axisZ": [0, 0, 1]})]}
blob = b"PSC1" + struct.pack("<i", len(json.dumps(meta))) + json.dumps(meta).encode()
assert run.decode_psc1(blob)["elements"][1]["orientedBox"]["frame"] == "bounds"
items = run.frame_items(meta)  # 7 non-focus, in order: ids 2,3,4,5,6,7,8
B45 = [0.70711, 0.70711, 0, -0.70711, 0.70711, 0, 0, 0, 1]
rows = [[0, 1, 1, 450, 0, 0, B45], [1, 1, 0, 0, 0, 0, [1, 0, 0, 0, 1, 0, 0, 0, 1]], [2, 2, 1, 300, 0, 0, [0] * 9], [3, 2, 1, 10, 0, 0, [0, 0, 0, 5, 0, 0, 1, 0, 0]], [4, 0, -1, 0, 0, 0, []], [5, 1, 1, 450, 0, 0, B45], [6, 1, 1, 450, 0, 0, B45]]
a = run.accuracy(meta, {"rows": rows})
assert a["rotated"] == 5 and a["rotatedBoxes"] == 2, a        # ids 2,4 are boxes with a rotated frame; 6 has no readable frame
assert abs(a["shareRotatedDrawnAxisAligned"] - 2 / 5) < 1e-9, a
assert a["unknownFrame"] == 1 and a["orientedBoxChecked"] == 2 and a["orientedBoxMismatch"] == 1, a  # id 8 is square-drawn on a 45 degree frame
assert a["runChecked"] == 1 and a["runMismatch"] == 0, a  # endpoints match the line in reverse order
assert a["bySource"]["9"]["rotatedBoxes"] == 1 and a["bySource"]["host"]["rotated"] == 4, a
assert run.census(meta)["byRepresentation"]["oriented-box"]["context"] == 6
f, c = run.page_requests([3, 1], "overview")
assert f["focusOnly"] and f["contextRepresentation"] == "none" and c["contextRepresentation"] == "overview" and c["contextPaddingFt"] == 10 and c["maxTriangles"] == 3_000_000
print("selftest ok")
roll = {"axisX": [1, 0, 0], "axisY": [0, 0.866, 0.5], "axisZ": [0, -0.5, 0.866]}  # rolled 30 degrees about X against an unrolled frame
assert run.oriented_box_agrees(roll, [0, 1, 1, 0, 0, 0, [1, 0, 0, 0, 1, 0, 0, 0, 1]]) is False
assert run.oriented_box_agrees({"axisX": [0, 1, 0], "axisY": [1, 0, 0], "axisZ": [0, 0, 1]}, [0, 1, 0, 0, 0, 0, [1, 0, 0, 0, 1, 0, 0, 0, 1]]) is True
print("selftest roll ok")

# Exercise admission against disposable files; never inspect or mutate the real slot.
import tempfile
with tempfile.TemporaryDirectory() as directory:
    original = run.LOCK, run.ORDER, run.SID
    try:
        run.LOCK = Path(directory) / "slot"
        run.ORDER = Path(directory) / "ORDER"
        run.SID = "probe-c"
        (Path(directory) / "QUEUE.txt").write_text("probe-c TAKING\n")
        run.ORDER.write_text("probe-o\nprobe-c\n")
        try:
            run.acquire_slot()
            raise AssertionError("Out-of-order acquisition succeeded")
        except RuntimeError:
            pass
        assert not run.LOCK.exists()
        run.ORDER.write_text("probe-c\nprobe-r\n")
        run.LOCK.mkdir()
        try:
            run.acquire_slot()
            raise AssertionError("Occupied slot acquisition succeeded")
        except FileExistsError:
            pass
        assert run.ORDER.read_text() == "probe-c\nprobe-r\n"
        run.LOCK.rmdir()
        run.acquire_slot()
        assert run.ORDER.read_text() == "probe-r\n"
        assert (run.LOCK / "holder").read_text().startswith("probe-c ")
    finally:
        run.LOCK, run.ORDER, run.SID = original
print("selftest FIFO admission ok")
