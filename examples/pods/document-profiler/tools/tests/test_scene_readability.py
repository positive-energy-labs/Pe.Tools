import contextlib
import importlib.util
import io
import json
import math
from pathlib import Path
import struct
import sys
import tempfile
import unittest

sys.dont_write_bytecode = True
TOOL = Path(__file__).resolve().parents[1] / "scene_readability.py"
spec = importlib.util.spec_from_file_location("scene_readability", TOOL)
sr = importlib.util.module_from_spec(spec)
spec.loader.exec_module(sr)


def box(category, x, y, focus=False, dx=1.0, dy=1.0, degrees=0.0, frame="bounds"):
    """An oriented-box element turned `degrees` about Z; bounds enclose the turned box, as the C# writer emits."""
    c, s = math.cos(math.radians(degrees)), math.sin(math.radians(degrees))
    hx, hy = abs(c) * dx / 2 + abs(s) * dy / 2, abs(s) * dx / 2 + abs(c) * dy / 2
    return {"handle": {"category": category, "elementId": 1, "uniqueId": category + str(x), "documentKey": "d", "linkInstanceId": None},
            "focus": focus, "representation": "oriented-box", "run": None, "firstVertex": 0, "vertexCount": 0, "categoryId": None,
            "orientedBox": {"center": [x + hx, y + hy, 0.5], "axisX": [c, s, 0], "axisY": [-s, c, 0], "axisZ": [0, 0, 1],
                            "halfSize": [dx / 2, dy / 2, 0.5], "frame": frame},
            "bounds": {"minX": x, "minY": y, "minZ": 0, "maxX": x + 2 * hx, "maxY": y + 2 * hy, "maxZ": 1}}


def run(start, end):
    e = box("Ducts", 0, 0, focus=True)
    e["representation"], e["orientedBox"] = "run", None
    e["run"] = {"start": start, "end": end, "crossSectionXAxis": [0, 0, 1], "shape": "round", "diameterFt": 1}
    return e


def psc1(elements, triangles=0, limit=None, unread=0, gaps=(), complete=None, drop=()):
    """Completeness follows Scene.cs: complete only with no limit and no gap but approximate."""
    gaps = [{"reason": "source-unread", "count": 1}] * unread + [{"reason": "deferred", "count": 3}] * bool(limit) + \
           [{"reason": r, "count": n} for r, n in gaps]
    if complete is None:
        complete = limit is None and all(g["reason"] == "approximate" for g in gaps)
    completeness = {"complete": complete, "deferredCandidates": 3 if limit else 0, "acquisitionLimitedElements": 1 if limit else 0, "limitReason": limit}
    meta = {"format": "space-scene-v6", "phase": "test", "triangles": triangles, "elements": elements, "evidence": {"coverage": gaps},
            "completeness": completeness, "sources": [{"state": "loaded"}] + [{"state": "unloaded"}] * unread}
    meta = json.dumps({k: v for k, v in meta.items() if k not in drop}).encode()
    pad = (-(8 + len(meta))) % 4
    return struct.pack("<II", sr.MAGIC, len(meta)) + meta + b"\0" * pad + b"\0" * (36 * triangles)


class SceneReadabilityTests(unittest.TestCase):
    def score(self, elements, **kw):
        with tempfile.TemporaryDirectory() as folder:
            path = Path(folder) / "scene.bin"
            path.write_bytes(psc1(elements, **kw))
            return sr.score(sr.load(path))

    def test_rotated_wing_as_square_boxes_and_centre_lines_are_flagged(self):
        elements = [box("Walls", i, 0) for i in range(3)] + [box("Walls", 9, 0, dx=4, dy=1)] + \
                   [box("Duct Center Line", 0, i) for i in range(2)] + [run([0, 0, 0], [10, 10, 0]), run([0, 0, 0], [10, 0, 0])]
        report = self.score(elements, unread=1)
        self.assertEqual((report["context"], report["contextBoxes"], report["envelopeBoxes"], report["equalXYBoxes"]), (6, 6, 6, 5))
        self.assertEqual(report["contextByCategory"], {"Duct Center Line": {"oriented-box": 2}, "Walls": {"oriented-box": 4}})
        self.assertEqual(report["noise"]["Duct Center Line"]["count"], 2)
        self.assertEqual([(b["fromDegrees"], b["count"]) for b in report["runBearingMod90"]], [(0, 1), (45, 1)])
        self.assertEqual(report["offAxisRunShare"], 0.5)
        self.assertTrue(report["verdict"].startswith("suspect: 83% of envelope boxes are square"))
        self.assertIn("off the 0/90 frame while context boxes are envelopes", report["verdict"])
        self.assertEqual(report["boxMaxExtentFt"]["max"], 4)
        self.assertEqual(report["equalXYByCategory"], {"Walls": 3, "Duct Center Line": 2})
        self.assertEqual(report["unreadSources"], 1)

    def test_oriented_diagonal_box_with_square_world_envelope_is_not_lossy(self):
        # A 1 x 1 ft box turned 45 degrees is square in its own frame and in world; a 2 x 1 ft one is square only in world.
        turned = [box("Walls", 0, 0, dx=2, dy=1, degrees=45, frame="symbol") for _ in range(4)]
        b = turned[0]["bounds"]
        self.assertAlmostEqual(b["maxX"] - b["minX"], b["maxY"] - b["minY"])
        report = self.score(turned + [run([0, 0, 0], [10, 10, 0])])
        self.assertEqual((report["contextBoxes"], report["rotatedBoxes"], report["envelopeBoxes"], report["equalXYBoxes"]), (4, 4, 0, 0))
        self.assertAlmostEqual(report["boxMaxExtentFt"]["max"], 2)
        self.assertTrue(report["verdict"].startswith("no readability flag"))
        # The same element as a world envelope is the lossy case.
        lossy = self.score([box("Walls", 0, 0, dx=b["maxX"] - b["minX"], dy=b["maxY"] - b["minY"]) for _ in range(4)] + [run([0, 0, 0], [10, 10, 0])])
        self.assertEqual(lossy["equalXYBoxes"], 4)
        self.assertIn("while context boxes are envelopes", lossy["verdict"])

    def test_clean_scene_raises_no_flag(self):
        report = self.score([box("Walls", i, 0, dx=4, dy=1) for i in range(5)] + [run([0, 0, 0], [0, 10, 0])])
        self.assertEqual(report["equalXYShare"], 0)
        self.assertEqual((report["coverage"], report["verdict"]), ("complete", "no readability flag raised (not proof it reads)"))
        self.assertEqual(self.score([box("Walls", 0, 0, dx=4)], gaps=[("approximate", 7)])["coverage"], "complete")

    def test_partial_scene_never_reads_clean(self):
        clean = [box("Walls", i, 0, dx=4, dy=1) for i in range(5)]
        for kw, coverage in (({"unread": 4}, "partial: 4 source-unread"),
                             ({"gaps": [("failed-geometry", 2), ("partial-geometry", 1)]}, "partial: 2 failed-geometry; 1 partial-geometry"),
                             ({"gaps": [("deferred", 5)]}, "partial: 5 deferred geometry reads"),
                             ({"complete": False}, "partial: scene says incomplete with no gap or limit named")):
            report = self.score(clean, **kw)
            self.assertEqual(report["coverage"], coverage)
            self.assertIn("on partial evidence", report["verdict"])
        # Visual flags stay in the verdict; the gap is disclosed beside them, not mixed in.
        suspect = self.score([box("Walls", i, 0) for i in range(5)], unread=1)
        self.assertTrue(suspect["verdict"].startswith("suspect: 100% of envelope boxes"))
        self.assertEqual(suspect["coverage"], "partial: 1 source-unread")

    def test_acquisition_limit_is_reported(self):
        report = self.score([box("Walls", 0, 0, dx=4)], triangles=2, limit="acquisition-budget")
        self.assertEqual(report["completeness"]["limitReason"], "acquisition-budget")
        self.assertEqual(report["coverage"], "partial: 3 deferred geometry reads; context cut by acquisition-budget: 1 elements limited, 3 candidates deferred")
        self.assertIn("on partial evidence", report["verdict"])

    def test_malformed_metadata_takes_the_structured_error_path(self):
        def damaged(edit):
            e = box("Walls", 0, 0) if edit[0] == "box" else run([0, 0, 0], [1, 0, 0])
            target = e["orientedBox"] if edit[0] == "box" else e["run"]
            if edit[2] is None:
                del target[edit[1]]
            else:
                target[edit[1]] = edit[2]
            return psc1([e])
        cases = [damaged(("box", k, v)) for k in ("axisX", "axisY", "axisZ", "halfSize") for v in (None, [0, 1])] + \
                [damaged(("run", k, v)) for k in ("start", "end") for v in (None, [0, 0])] + \
                [psc1([], drop=(k,)) for k in ("completeness", "sources", "evidence")]
        with tempfile.TemporaryDirectory() as folder:
            for i, data in enumerate(cases):
                path = Path(folder) / f"{i}.bin"
                path.write_bytes(data)
                with self.assertRaises(ValueError):
                    sr.load(path)
            with contextlib.redirect_stdout(io.StringIO()) as out:
                self.assertEqual(sr.main([str(path)]), 1)
            self.assertIn('"error"', out.getvalue())

    def test_rejects_unreadable_scenes(self):
        with tempfile.TemporaryDirectory() as folder:
            path = Path(folder) / "x.bin"
            for data, message in ((b"NOPE0000", "not a PSC1"),
                                  (psc1([]).replace(b"space-scene-v6", b"space-scene-v3"), "space-scene-v3"),
                                  (psc1([], triangles=1)[:-4], "payload bytes"),
                                  (psc1([box("Walls", 0, 0)]).replace(b'"oriented-box"', b'"box"         '), "unreadable 'box'")):
                path.write_bytes(data)
                with self.assertRaisesRegex(ValueError, message):
                    sr.load(path)


if __name__ == "__main__":
    unittest.main()
