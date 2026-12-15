import importlib.util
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


def psc1(elements, triangles=0, limit=None):
    completeness = {"complete": limit is None, "deferredCandidates": 3 if limit else 0, "acquisitionLimitedElements": 1 if limit else 0, "limitReason": limit}
    meta = json.dumps({"format": "space-scene-v6", "phase": "test", "triangles": triangles, "elements": elements,
                       "completeness": completeness, "sources": [{"state": "loaded"}, {"state": "unloaded"}]}).encode()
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
        report = self.score(elements)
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
        self.assertTrue(report["verdict"].startswith("no readability flag"))

    def test_acquisition_limit_is_reported(self):
        report = self.score([box("Walls", 0, 0, dx=4)], triangles=2, limit="acquisition-budget")
        self.assertEqual(report["completeness"]["limitReason"], "acquisition-budget")
        self.assertIn("context cut by acquisition-budget", report["verdict"])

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
