#!/usr/bin/env python3
"""
Separate out-of-process IfcOpenShell -> canonical Pe.Space PESG v1 helper.

- Runs as an independent OS process (LGPL-3.0 process boundary; never linked into Pe.Space / Pe.App / Pe.Host).
- Never reads stdin; accepts explicit CLI arguments only.
- Emits byte-exact PESG v1 chunks matching dotnet/Pe.Space/GeometryChunkCodec.cs (Float32, PrimKind.Mesh, ElementId=0)
  plus an aggregate manifest.json into --out-dir.
- Never prints model contents, project names, GlobalIds, or coordinates to stdout or stderr.
"""
import argparse
import hashlib
import json
import os
import struct
import sys
import time
from pathlib import Path

PROTOCOL_VERSION = 1
HELPER_VERSION = "pe-ifc-helper/1"
METERS_PER_FOOT = 0.3048
MESHER_LINEAR_DEFLECTION_M = 0.001
MAX_THREADS = 6
MAX_TIMEOUT_SECONDS = 120.0

# Exact Revit category & HeightRole mapping matching dotnet/Pe.Space/Ifc/IfcFastReader.cs
# HeightRole flags: None=0, Floor=1, Overhead=2, ByGeometry=4
CLASS_MAP = {
    "IfcWall": ("Walls", 0), "IfcWallStandardCase": ("Walls", 0), "IfcWallElementedCase": ("Walls", 0),
    "IfcCurtainWall": ("Walls", 0),
    "IfcSlab": ("Floors", 3), "IfcSlabStandardCase": ("Floors", 3), "IfcSlabElementedCase": ("Floors", 3),
    "IfcRoof": ("Roofs", 2),
    "IfcCovering": ("Ceilings", 2),
    "IfcBeam": ("Structural Framing", 0), "IfcBeamStandardCase": ("Structural Framing", 0),
    "IfcMember": ("Structural Framing", 0), "IfcMemberStandardCase": ("Structural Framing", 0),
    "IfcPlate": ("Structural Framing", 0), "IfcPlateStandardCase": ("Structural Framing", 0),
    "IfcColumn": ("Structural Columns", 0), "IfcColumnStandardCase": ("Structural Columns", 0),
    "IfcFooting": ("Structural Foundations", 0), "IfcPile": ("Structural Foundations", 0),
    "IfcDoor": ("Doors", 0), "IfcDoorStandardCase": ("Doors", 0),
    "IfcWindow": ("Windows", 0), "IfcWindowStandardCase": ("Windows", 0),
    "IfcStair": ("Stairs", 0), "IfcStairFlight": ("Stairs", 0),
    "IfcRamp": ("Ramps", 0), "IfcRampFlight": ("Ramps", 0),
    "IfcRailing": ("Railings", 0),
    "IfcDuctSegment": ("Ducts", 0), "IfcDuctFitting": ("Duct Fittings", 0),
    "IfcAirTerminal": ("Air Terminals", 0), "IfcAirTerminalBox": ("Mechanical Equipment", 0),
    "IfcPipeSegment": ("Pipes", 0), "IfcPipeFitting": ("Pipe Fittings", 0),
    "IfcFlowSegment": ("Pipes", 0), "IfcFlowFitting": ("Pipe Fittings", 0),
    "IfcFlowTerminal": ("Mechanical Equipment", 0), "IfcFlowController": ("Mechanical Equipment", 0),
    "IfcFlowMovingDevice": ("Mechanical Equipment", 0), "IfcFlowStorageDevice": ("Mechanical Equipment", 0),
    "IfcFlowTreatmentDevice": ("Mechanical Equipment", 0), "IfcEnergyConversionDevice": ("Mechanical Equipment", 0),
    "IfcDistributionElement": ("Mechanical Equipment", 0), "IfcDistributionControlElement": ("Mechanical Equipment", 0),
    "IfcDistributionFlowElement": ("Mechanical Equipment", 0), "IfcDistributionChamberElement": ("Mechanical Equipment", 0),
    "IfcEquipmentElement": ("Mechanical Equipment", 0), "IfcElectricalElement": ("Electrical Equipment", 0),
    "IfcCableCarrierSegment": ("Cable Trays", 0), "IfcCableCarrierFitting": ("Cable Tray Fittings", 0),
    "IfcCableSegment": ("Conduits", 0), "IfcCableFitting": ("Conduit Fittings", 0),
    "IfcLightFixture": ("Lighting Fixtures", 0), "IfcSanitaryTerminal": ("Plumbing Fixtures", 0),
    "IfcFireSuppressionTerminal": ("Sprinklers", 0),
    "IfcFurnishingElement": ("Furniture", 0), "IfcFurniture": ("Furniture", 0),
    "IfcSystemFurnitureElement": ("Furniture", 0),
    "IfcBuildingElementProxy": ("Generic Models", 4), "IfcProxy": ("Generic Models", 4),
    "IfcBuildingElementPart": ("Generic Models", 4), "IfcBuildingElement": ("Generic Models", 4),
    "IfcDiscreteAccessory": ("Generic Models", 0), "IfcMechanicalFastener": ("Generic Models", 0),
    "IfcFastener": ("Generic Models", 0), "IfcReinforcingBar": ("Structural Rebar", 0),
    "IfcReinforcingMesh": ("Structural Rebar", 0), "IfcTendon": ("Structural Rebar", 0),
    "IfcShadingDevice": ("Generic Models", 0), "IfcChimney": ("Generic Models", 0),
    "IfcTransportElement": ("Specialty Equipment", 0), "IfcCivilElement": ("Generic Models", 0),
    "IfcProjectionElement": ("Generic Models", 0),
    "IfcSite": ("Topography", 0), "IfcGeographicElement": ("Topography", 0),
}

NON_PHYS_TYPES = {
    "IfcSpace", "IfcOpeningElement", "IfcOpeningStandardCase",
    "IfcAnnotation", "IfcGrid", "IfcVirtualElement",
    "IfcBuilding", "IfcBuildingStorey", "IfcProject",
}


def read_vm_rss_bytes() -> int:
    try:
        with open("/proc/self/status", "r", encoding="utf-8") as f:
            for line in f:
                if line.startswith("VmRSS:"):
                    return int(line.split()[1]) * 1024
    except Exception:
        pass
    return 0


def sha256_file(path: Path) -> str:
    h = hashlib.sha256()
    with path.open("rb") as f:
        while True:
            chunk = f.read(4 * 1024 * 1024)
            if not chunk:
                break
            h.update(chunk)
    return h.hexdigest()


def map_ifc_class(cls_name: str) -> tuple[str, int]:
    return CLASS_MAP.get(cls_name, ("Generic Models", 4))


def height_role_str(hr: int) -> str:
    if hr == 0:
        return "None"
    parts = []
    if hr & 1:
        parts.append("Floor")
    if hr & 2:
        parts.append("Overhead")
    if hr & 4:
        parts.append("ByGeometry")
    return ", ".join(parts)


def box_overlaps(a: tuple[float, ...], b: tuple[float, ...]) -> bool:
    return (
        a[0] <= b[3] and a[3] >= b[0]
        and a[1] <= b[4] and a[4] >= b[1]
        and a[2] <= b[5] and a[5] >= b[2]
    )


def encode_pesg_v1(np_mod, subject_uid: str, category: str, height_role: int, box6: tuple[float, ...], tris_f32) -> tuple[bytes, str]:
    """Byte-exact PESG v1 encoder matching dotnet/Pe.Space/GeometryChunkCodec.cs."""
    tri_count = int(tris_f32.shape[0])
    uid_b = subject_uid.encode("utf-8")
    cat_b = category.encode("utf-8")
    header = struct.pack("<4sHBBii", b"PESG", 1, 1, 0, 1, tri_count)
    row = (
        struct.pack("<q", 0)                              # ElementId = 0 (never Revit ElementId)
        + struct.pack("<i", len(uid_b)) + uid_b           # UniqueId = "ifc:<GlobalId>"
        + struct.pack("<i", len(cat_b)) + cat_b           # Category
        + struct.pack("<BB", 1, height_role)              # PrimKind.Mesh (1), HeightRole
        + struct.pack("<6d", *box6)                       # Aabb (float64)
        + struct.pack("<iiB", tri_count, -1, 0)           # Triangles, Layer=null (-1), Extrusion=null (0)
    )
    tri_bytes = np_mod.ascontiguousarray(tris_f32, dtype="<f4").tobytes()
    payload = header + row + tri_bytes
    return payload, hashlib.sha256(payload).hexdigest()


def filter_degenerate_tris(np_mod, tris_f32):
    if tris_f32.shape[0] == 0:
        return tris_f32
    ab = tris_f32[:, 1, :] - tris_f32[:, 0, :]
    ac = tris_f32[:, 2, :] - tris_f32[:, 0, :]
    cr = np_mod.cross(ab, ac)
    area2 = np_mod.einsum("ij,ij->i", cr, cr)
    finite = np_mod.all(np_mod.isfinite(tris_f32), axis=(1, 2))
    mask = finite & (area2 >= 1e-12)
    return tris_f32[mask]


def load_scope_boxes(path: Path | None) -> list[tuple[float, float, float, float, float, float]] | None:
    if path is None:
        return None
    raw = json.loads(path.read_text(encoding="utf-8-sig"))
    if not isinstance(raw, list):
        raise ValueError("scope-boxes-json must contain a JSON array of 6-number AABBs.")
    boxes: list[tuple[float, float, float, float, float, float]] = []
    for entry in raw:
        if not isinstance(entry, list) or len(entry) != 6:
            raise ValueError("Every scope box must be a 6-number array [minX,minY,minZ,maxX,maxY,maxZ].")
        vals = tuple(float(v) for v in entry)
        if not (vals[0] <= vals[3] and vals[1] <= vals[4] and vals[2] <= vals[5]):
            raise ValueError("Scope box min coordinates must not exceed max coordinates.")
        boxes.append(vals)
    return boxes


def main(argv: list[str]) -> int:
    parser = argparse.ArgumentParser(description="Out-of-process IfcOpenShell -> PESG v1 helper.")
    parser.add_argument("--version", action="store_true", help="Print helper protocol and IfcOpenShell version JSON.")
    parser.add_argument("--ifc", type=str, help="Absolute path to input IFC file.")
    parser.add_argument("--out-dir", type=str, help="Output directory for manifest.json and chunks/*.pesg.")
    parser.add_argument("--scope-boxes-json", type=str, default=None, help="Optional JSON file of source-local AABB boxes.")
    parser.add_argument("--threads", type=int, default=4, help="Worker thread count (clamped to 1..6).")
    parser.add_argument("--timeout-seconds", type=float, default=30.0, help="Geometry extraction deadline (1..120s).")
    parser.add_argument("--expected-sha256", dest="expected_sha256", help="Expected lowercase SHA-256 of the immutable input copy.")
    args = parser.parse_args(argv)

    try:
        import numpy as np
        import ifcopenshell
        import ifcopenshell.geom
    except Exception as exc:
        sys.stderr.write(f"pe-ifc-helper: runtime dependency unavailable: {type(exc).__name__}\n")
        return 3

    if args.version:
        print(json.dumps({
            "helper": HELPER_VERSION,
            "protocolVersion": PROTOCOL_VERSION,
            "ifcopenshell": getattr(ifcopenshell, "version", "unknown"),
            "numpy": getattr(np, "__version__", "unknown"),
            "license": "LGPL-3.0-or-later",
        }))
        return 0

    if not args.ifc or not args.out_dir:
        sys.stderr.write("pe-ifc-helper: --ifc and --out-dir are required.\n")
        return 2

    ifc_path = Path(args.ifc)
    if not ifc_path.is_file():
        sys.stderr.write("pe-ifc-helper: input IFC file does not exist.\n")
        return 2

    threads = max(1, min(MAX_THREADS, int(args.threads)))
    timeout_s = max(1.0, min(MAX_TIMEOUT_SECONDS, float(args.timeout_seconds)))

    try:
        scope_boxes = load_scope_boxes(Path(args.scope_boxes_json)) if args.scope_boxes_json else None
    except Exception as exc:
        sys.stderr.write(f"pe-ifc-helper: invalid scope boxes: {exc}\n")
        return 2

    out_dir = Path(args.out_dir)
    chunks_dir = out_dir / "chunks"
    chunks_dir.mkdir(parents=True, exist_ok=True)

    file_bytes = ifc_path.stat().st_size
    file_sha = sha256_file(ifc_path)
    if args.expected_sha256 and file_sha.lower() != args.expected_sha256.strip().lower():
        sys.stderr.write("pe-ifc-helper: input SHA-256 mismatch against immutable copy.\n")
        return 4

    t0 = time.perf_counter()
    try:
        model = ifcopenshell.open(str(ifc_path))
    except Exception as exc:
        sys.stderr.write(f"pe-ifc-helper: failed to open IFC file: {type(exc).__name__}\n")
        return 4
    open_ms = (time.perf_counter() - t0) * 1000.0

    # Track every physical product with a representation; NEVER collapse duplicate GlobalIds silently.
    expected_phys: dict[str, str] = {}
    duplicate_gids: set[str] = set()
    unidentified_products = 0
    for p in model.by_type("IfcProduct"):
        cls = p.is_a()
        if cls in NON_PHYS_TYPES:
            continue
        if getattr(p, "Representation", None) is not None:
            gid = getattr(p, "GlobalId", None)
            if gid and str(gid).strip():
                g = str(gid).strip()
                if g in expected_phys:
                    duplicate_gids.add(g)
                else:
                    expected_phys[g] = cls
            else:
                unidentified_products += 1

    settings = ifcopenshell.geom.settings()
    settings.set("use-world-coords", True)
    settings.set("disable-opening-subtractions", False)
    settings.set("mesher-linear-deflection", MESHER_LINEAR_DEFLECTION_M)

    t1 = time.perf_counter()
    try:
        it = ifcopenshell.geom.iterator(settings, model, threads, exclude=list(NON_PHYS_TYPES))
    except Exception as exc:
        sys.stderr.write(f"pe-ifc-helper: failed to initialize geometry iterator: {type(exc).__name__}\n")
        return 4

    raw_elems: dict[str, dict] = {}
    seen_step_ids: dict[str, set[int]] = {}
    timed_out = False
    iterator_errors = 0
    if it.initialize():
        while True:
            try:
                shape = it.get()
                gid = str(shape.guid).strip() if getattr(shape, "guid", None) else ""
                step_id = int(getattr(shape, "id", 0))
                if not gid:
                    unidentified_products += 1
                else:
                    ids = seen_step_ids.setdefault(gid, set())
                    if step_id:
                        ids.add(step_id)
                        if len(ids) > 1:
                            duplicate_gids.add(gid)
                    if gid not in duplicate_gids:
                        verts = np.asarray(shape.geometry.verts, dtype=np.float64)
                        faces = np.asarray(shape.geometry.faces, dtype=np.int32)
                        if verts.size >= 9 and faces.size >= 3:
                            pts_ft = (verts.reshape(-1, 3) / METERS_PER_FOOT).astype(np.float32)
                            tris = filter_degenerate_tris(np, pts_ft[faces.reshape(-1, 3)])
                            if tris.shape[0] > 0:
                                if gid not in raw_elems:
                                    raw_elems[gid] = {"cls": shape.type, "parts": [tris]}
                                else:
                                    raw_elems[gid]["parts"].append(tris)
            except Exception:
                iterator_errors += 1
            if (time.perf_counter() - t1) > timeout_s:
                timed_out = True
                break
            if not it.next():
                break

    # Remove any GlobalId discovered as duplicate during iteration so it can never silently bind.
    for dup_gid in duplicate_gids:
        raw_elems.pop(dup_gid, None)

    geom_ms = (time.perf_counter() - t1) * 1000.0

    manifest_elements = []
    written_chunks: set[str] = set()
    total_triangles = 0
    for gid in sorted(raw_elems.keys()):
        data = raw_elems[gid]
        tris = data["parts"][0] if len(data["parts"]) == 1 else np.concatenate(data["parts"], axis=0)
        bmin = tris.reshape(-1, 3).min(axis=0).astype(np.float64)
        bmax = tris.reshape(-1, 3).max(axis=0).astype(np.float64)
        box6 = (float(bmin[0]), float(bmin[1]), float(bmin[2]), float(bmax[0]), float(bmax[1]), float(bmax[2]))
        if scope_boxes is not None and not any(box_overlaps(box6, sb) for sb in scope_boxes):
            continue
        cat, hr = map_ifc_class(data["cls"])
        subject_uid = f"ifc:{gid}"
        payload, chunk_sha = encode_pesg_v1(np, subject_uid, cat, hr, box6, tris)
        if chunk_sha not in written_chunks:
            (chunks_dir / f"{chunk_sha}.pesg").write_bytes(payload)
            written_chunks.add(chunk_sha)
        tri_count = int(tris.shape[0])
        total_triangles += tri_count
        manifest_elements.append({
            "globalId": gid,
            "ifcClass": data["cls"],
            "category": cat,
            "heightRole": height_role_str(hr),
            "localBox": list(box6),
            "triangleCount": tri_count,
            "chunkSha256": chunk_sha,
            "chunkBytes": len(payload),
        })

    # Always disclose every duplicate or unacquired expected physical product (timeout OR unsupported/empty).
    failed_elements = []
    missing_reason = "timeout" if timed_out else "no-geometry-emitted"
    for gid in sorted(expected_phys.keys()):
        cls = expected_phys[gid]
        cat, _ = map_ifc_class(cls)
        if gid in duplicate_gids:
            failed_elements.append({
                "globalId": gid,
                "ifcClass": cls,
                "category": cat,
                "reason": "duplicate-global-id",
            })
        elif gid not in raw_elems:
            failed_elements.append({
                "globalId": gid,
                "ifcClass": cls,
                "category": cat,
                "reason": missing_reason,
            })

    manifest = {
        "protocolVersion": PROTOCOL_VERSION,
        "helperVersion": HELPER_VERSION,
        "ifcOpenShellVersion": getattr(ifcopenshell, "version", "unknown"),
        "mesherLinearDeflectionFt": MESHER_LINEAR_DEFLECTION_M / METERS_PER_FOOT,
        "fileSha256": file_sha,
        "fileBytes": file_bytes,
        "schema": str(getattr(model, "schema", "UNKNOWN")),
        "timedOut": timed_out,
        "openMs": round(open_ms, 2),
        "geomMs": round(geom_ms, 2),
        "vmRssBytes": read_vm_rss_bytes(),
        "expectedPhysicalElements": len(expected_phys),
        "acquiredElements": len(raw_elems),
        "emittedElements": len(manifest_elements),
        "duplicateGlobalIds": sorted(duplicate_gids),
        "unidentifiedProducts": unidentified_products,
        "iteratorErrors": iterator_errors,
        "scopedElements": len(manifest_elements),
        "totalTriangles": total_triangles,
        "elements": manifest_elements,
        "failedElements": failed_elements,
    }
    (out_dir / "manifest.json").write_text(json.dumps(manifest), encoding="utf-8")
    return 0


if __name__ == "__main__":
    raise SystemExit(main(sys.argv[1:]))
