"""M1-e same-frame witness, IFC half. Development-only: needs IfcOpenShell (reference, never shipped).

    python ifc_frame.py corners <file.ifc> [--per-corner N]          far-corner exactly-faceted products, IFC side only
    python ifc_frame.py compare <capture.json> <out.json> <ifc-dir>...  Revit capture (ifc-frame.cs.template) vs IFC files

Exactly faceted: every body item, through mapped items, is an explicit-vertex face set (polygonal or triangulated face
set, faceted brep, face/shell-based surface model of poly loops), and the product has no openings or booleans. For such
a product the box of its stated vertices is exact on both sides, so all six faces must agree to TOL_FT. Vertices are
placed with the file's own placement chain and mapped-item operators; IfcOpenShell's geometry iterator re-derives every
compared box as a second witness of that math. Nothing is fitted: a uniform offset is reported, never removed.
"""
import hashlib, json, math, mmap, sys
from pathlib import Path

import numpy as np
import ifcopenshell
import ifcopenshell.geom
import ifcopenshell.util.placement
import ifcopenshell.util.unit

TOL_FT = 0.003  # the I1 seam contract's per-face bar
FT = 0.3048
FACETED = {"IfcPolygonalFaceSet", "IfcTriangulatedFaceSet", "IfcFacetedBrep", "IfcShellBasedSurfaceModel",
           "IfcFaceBasedSurfaceModel"}
SKIP = {"IfcOpeningElement", "IfcSpace", "IfcAnnotation", "IfcGrid", "IfcSite"}


def prefix_sha(path: Path) -> tuple[str, int]:
    with path.open("rb") as f:
        return hashlib.sha256(f.read(16 << 20)).hexdigest(), path.stat().st_size


def operator(op) -> np.ndarray:
    """IfcCartesianTransformationOperator3D(nonUniform) as a 4x4 matrix in file units."""
    def v(d, fallback):
        return np.array(d.DirectionRatios if d else fallback, float) / np.linalg.norm(d.DirectionRatios if d else fallback)
    x = v(op.Axis1, (1, 0, 0))
    z = v(getattr(op, "Axis3", None), (0, 0, 1))
    y = v(op.Axis2, np.cross(z, x))
    s = op.Scale if op.Scale is not None else 1.0
    sy = getattr(op, "Scale2", None) or s
    sz = getattr(op, "Scale3", None) or s
    m = np.eye(4)
    m[:3, 0], m[:3, 1], m[:3, 2] = x * s, y * sy, z * sz
    m[:3, 3] = op.LocalOrigin.Coordinates
    return m


def item_points(item) -> list | None:
    """Explicit vertices of a faceted item, or None if the item is not faceted."""
    t = item.is_a()
    if t in ("IfcPolygonalFaceSet", "IfcTriangulatedFaceSet"):
        return list(item.Coordinates.CoordList)
    if t == "IfcFacetedBrep":
        shells = [item.Outer]
    elif t == "IfcShellBasedSurfaceModel":
        shells = list(item.SbsmBoundary)
    elif t == "IfcFaceBasedSurfaceModel":
        shells = list(item.FbsmFaces)
    else:
        return None
    pts = []
    for shell in shells:
        for face in shell.CfsFaces:
            for bound in face.Bounds:
                loop = bound.Bound
                if not loop.is_a("IfcPolyLoop"):
                    return None
                pts.extend(p.Coordinates for p in loop.Polygon)
    return pts


def body_points(rep, matrix) -> list | None:
    """World vertices (file units) of a representation, None if any item is not exactly faceted."""
    out = []
    for item in rep.Items:
        if item.is_a("IfcMappedItem"):
            source = item.MappingSource
            m = matrix @ operator(item.MappingTarget) @ ifcopenshell.util.placement.get_axis2placement(source.MappingOrigin)
            inner = body_points(source.MappedRepresentation, m)
            if inner is None:
                return None
            out.extend(inner)
            continue
        if item.is_a() not in FACETED:
            return None
        pts = item_points(item)
        if pts is None:
            return None
        p = np.c_[np.array(pts, float).reshape(-1, 3), np.ones(len(pts))]
        out.extend((p @ matrix.T)[:, :3].tolist())
    return out


def bodies(product):
    shape = product.Representation
    if not shape:
        return []
    reps = [r for r in shape.Representations if r.RepresentationIdentifier in ("Body", "Facetation", None)]
    return reps or [r for r in shape.Representations if r.RepresentationIdentifier not in ("Axis", "Box", "FootPrint", "Annotation")]


class File:
    def __init__(self, path: Path):
        self.path = path
        self.f = ifcopenshell.open(str(path))
        self.unit_ft = ifcopenshell.util.unit.calculate_unit_scale(self.f) / FT
        self.voided = {r.RelatingBuildingElement.id() for r in self.f.by_type("IfcRelVoidsElement")}

    def exact_box(self, product) -> tuple[list | None, str]:
        if product.id() in self.voided:
            return None, "openings"
        reps = bodies(product)
        if not reps:
            return None, "no body"
        placement = ifcopenshell.util.placement.get_local_placement(product.ObjectPlacement) if product.ObjectPlacement else np.eye(4)
        pts = []
        for rep in reps:
            got = body_points(rep, placement)
            if got is None:
                return None, "not exactly faceted"
            pts.extend(got)
        if not pts:
            return None, "no vertices"
        a = np.array(pts) * self.unit_ft
        return [*a.min(0).tolist(), *a.max(0).tolist()], "exact"

    def kernel_box(self, product) -> list | None:
        s = ifcopenshell.geom.settings()
        s.set("use-world-coords", True)
        try:
            shape = ifcopenshell.geom.create_shape(s, product)
        except Exception:  # noqa: BLE001 - the kernel's failure is recorded as a missing second witness
            return None
        v = np.array(shape.geometry.verts, float).reshape(-1, 3) / FT  # kernel output is metres
        return [*v.min(0).tolist(), *v.max(0).tolist()] if len(v) else None


def corners(path: str, per_corner: int = 2) -> int:
    ifc = File(Path(path))
    rows = []
    for p in ifc.f.by_type("IfcProduct"):
        if p.is_a() in SKIP or not p.Representation:
            continue
        box, why = ifc.exact_box(p)
        if box:
            rows.append((p, box))
    lo = np.min([b[:3] for _, b in rows], 0)
    hi = np.max([b[3:] for _, b in rows], 0)
    picked = {}
    for c in range(8):
        sel = [(c >> k) & 1 for k in range(3)]
        corner = np.where(sel, hi, lo)
        near = sorted((r for r in rows if r[0].GlobalId not in picked),
                      key=lambda r: np.linalg.norm(np.where(sel, r[1][3:], r[1][:3]) - corner))[:per_corner]
        for p, box in near:
            row = picked.setdefault(p.GlobalId, {"class": p.is_a(), "box": box, "corners": []})
            row["corners"].append(c)
            if "kernelVsExactFt" not in row:
                kernel = ifc.kernel_box(p)
                row["kernelVsExactFt"] = deviation(box, kernel) if kernel else None
    print(json.dumps({"file": Path(path).name, "exactlyFaceted": len(rows), "extentsFt": [*lo.tolist(), *hi.tolist()],
                      "picked": picked}, indent=1))
    return 0


def deviation(a, b):
    return [round(y - x, 6) for x, y in zip(a, b)]


def guid_hits(path: Path, guids: list[bytes]) -> int:
    if path.stat().st_size == 0:  # mmap refuses an empty file; it holds no GUIDs
        return 0
    with path.open("rb") as f, mmap.mmap(f.fileno(), 0, access=mmap.ACCESS_READ) as m:
        return sum(m.find(b"'" + g + b"'") >= 0 for g in guids)


def compare(capture_path: str, out_path: str, dirs: list[str]) -> int:
    capture = json.loads(Path(capture_path).read_text(encoding="utf-8-sig"))
    candidates = [p for d in dirs for p in Path(d).glob("*.ifc")]
    index = {}
    for p in candidates:
        index.setdefault(prefix_sha(p), []).append(p)
    report = {"capture": Path(capture_path).name, "host": "(private)", "revit": capture.get("revit"),
              "toleranceFt": TOL_FT, "links": []}
    for link in capture["links"]:
        key = (link.get("ifcPrefixSha256"), link.get("ifcBytes"))
        match, by = index.get(key, []), "prefix-sha256+size"
        if not match and not link.get("ifcPrefixSha256"):
            # No readable IFC beside the link (not hydrated, or only the cache survives): fall back to the workbench file
            # holding most of 16 captured GUIDs of elements with geometry (Revit-only elements carry GUIDs the file lacks;
            # a clear majority, no tie). Weaker than the hash (another version of the same model shares GUIDs), so the row
            # says how it matched; a moved element shows up as a MISS, never a fit.
            pool = list(dict.fromkeys(e["ifcGuid"].encode() for e in link["elements"] if e["ifcGuid"] and e["box"]))
            guids = pool[::max(1, len(pool) // 16)][:16]
            hits = sorted(((guid_hits(p, guids), p) for p in candidates), key=lambda h: -h[0]) if len(guids) >= 8 else []
            ok = bool(hits) and hits[0][0] * 2 > len(guids) and (len(hits) == 1 or hits[1][0] < hits[0][0])
            match, by = ([hits[0][1]] if ok else []), f"guid {hits[0][0]}/{len(guids)}" if hits else "guid"
        entry = {"link": link["name"], "elementCount": link["elementCount"], "withGuid": link["withGuid"],
                 "ifcNewerThanCache": link["ifcNewerThanCache"], "instances": len(link["instances"]),
                 "matchedFile": match[0].name if match else None, "matchedBy": by if match else None}
        report["links"].append(entry)
        if not match:
            entry["verdict"] = "UNMATCHED: no workbench IFC file with this 16 MiB prefix hash and size, nor one holding a clear majority of captured GUIDs"
            continue
        ifc = File(match[0])
        rows = []
        for e in link["elements"]:
            row = {"elementId": e["elementId"], "ifcGuid": e["ifcGuid"], "corners": e["corners"], "revitCurved": e["curved"]}
            rows.append(row)
            try:
                product = ifc.f.by_guid(e["ifcGuid"]) if e["ifcGuid"] else None
            except RuntimeError:  # a GUID Revit carries that the file does not hold is a finding, not a crash
                product = None
            if product is None or e["box"] is None:
                row["status"] = "no product" if e["box"] else "no Revit vertices"
                continue
            row["class"] = product.is_a()
            box, why = ifc.exact_box(product)
            row["status"] = why
            if box is None or e["curved"]:
                continue
            kernel = ifc.kernel_box(product)
            row["revitBox"], row["ifcBox"] = e["box"], box
            row["faceDeviationFt"] = deviation(box, e["box"])
            row["kernelVsExactFt"] = deviation(box, kernel) if kernel else None
        # Eligible: exactly faceted on both sides and cross-checked by the kernel (an unverified IFC box never counts).
        exact = [r for r in rows if "faceDeviationFt" in r and r["kernelVsExactFt"] is not None]
        lo, hi = np.array(link["extents"][:3]), np.array(link["extents"][3:])
        chosen, seen, covered = [], set(), set()
        for c in range(8):  # two nearest products picked FOR this far corner, one IFC product (GUID) counted once
            sel = [(c >> k) & 1 for k in range(3)]
            corner = np.where(sel, hi, lo)
            near = sorted((r for r in exact if c in r["corners"] and r["ifcGuid"] not in seen),
                          key=lambda r: np.linalg.norm(np.where(sel, r["revitBox"][3:], r["revitBox"][:3]) - corner))
            taken = 0
            for r in near:
                if taken == 2: break
                if r["ifcGuid"] in seen: continue
                chosen.append(r); seen.add(r["ifcGuid"]); covered.add(c); taken += 1
        worst = max((abs(d) for r in chosen for d in r["faceDeviationFt"]), default=None)
        kernel_worst = max((abs(d) for r in chosen for d in r["kernelVsExactFt"]), default=None)
        offsets = np.array([r["faceDeviationFt"] for r in chosen]) if chosen else None
        # PASS needs >= 8 distinct IFC products spread over >= 6 of the 8 far corners, every face within tolerance,
        # and the kernel agreeing with the entity-graph box within tolerance.
        verdict = ("TOO FEW" if len(seen) < 8 or len(covered) < 6 else "MISS" if worst > TOL_FT else
                   "KERNEL DISAGREES" if kernel_worst > TOL_FT else "PASS")
        entry.update({
            "candidates": len(rows), "exactlyFaceted": len(exact), "compared": len(chosen),
            "uniqueGuids": len(seen), "cornersCovered": sorted(covered),
            "worstFaceDeviationFt": worst, "worstKernelVsExactFt": kernel_worst,
            "meanFaceDeviationFt": offsets.mean(0).round(6).tolist() if offsets is not None else None,
            "verdict": verdict,
            "compared_rows": chosen, "other_rows": [r for r in rows if r not in chosen],
        })
    Path(out_path).write_text(json.dumps(report, indent=1), encoding="utf-8")
    for e in report["links"]:
        print(f"{e['link'][:40]:40} {e.get('matchedFile')} compared={e.get('compared')} guids={e.get('uniqueGuids')} "
              f"corners={len(e.get('cornersCovered') or [])} worst={e.get('worstFaceDeviationFt')} "
              f"kernel={e.get('worstKernelVsExactFt')} {e['verdict']}")
    return 0


if __name__ == "__main__":
    a = sys.argv[1:]
    if a and a[0] == "corners":
        sys.exit(corners(a[1], int(a[a.index("--per-corner") + 1]) if "--per-corner" in a else 2))
    if a and a[0] == "compare" and len(a) >= 4:
        sys.exit(compare(a[1], a[2], a[3:]))
    sys.exit(__doc__)
