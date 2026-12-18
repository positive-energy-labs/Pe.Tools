#!/usr/bin/env python3
"""
Compares a live Revit R25 NativeIfcLinkCapture JSON against IfcOpenShell geometry
(sibling to Pe.Space.Ifc.IfcNativeParity.Compare for C# IfcFastReader).
Proves true native Revit parity for BOTH C# IfcFastReader AND IfcOpenShell sidecar,
measuring IFC_GUID match rate, AABB error, 3D point-to-triangle surface distance,
and median centroid shift (detecting Internal Origin vs Project Base Point offsets).
"""
import argparse, hashlib, json, math, sys
from pathlib import Path
import numpy as np
import ifcopenshell
import ifcopenshell.geom

METERS_PER_FOOT = 0.3048

def sha256_file(path: str) -> str:
    h = hashlib.sha256()
    with open(path, "rb") as f:
        while True:
            b = f.read(4 * 1024 * 1024)
            if not b:
                break
            h.update(b)
    return h.hexdigest()

def apply_frame(pts: np.ndarray, m: list[float]) -> np.ndarray:
    """Applies Frame3.ToMatrix() (4x4 row-vector convention: [Xx,Xy,Xz,0, Yx,Yy,Yz,0, Zx,Zy,Zz,0, Ox,Oy,Oz,1])."""
    R = np.array([[m[0], m[1], m[2]], [m[4], m[5], m[6]], [m[8], m[9], m[10]]], dtype=np.float64)
    O = np.array([m[12], m[13], m[14]], dtype=np.float64)
    return pts @ R + O

def point_to_tris_min_dist(pt: np.ndarray, tris: np.ndarray) -> float:
    """Vectorized exact point-to-triangle distance (or closest vertex/edge/face bound) over element tris."""
    # Exact projection onto triangle planes + barycentric clamping
    a = tris[:, 0, :].astype(np.float64)
    b = tris[:, 1, :].astype(np.float64)
    c = tris[:, 2, :].astype(np.float64)
    ab = b - a
    ac = c - a
    ap = pt[None, :] - a
    d1 = np.einsum("ij,ij->i", ab, ap)
    d2 = np.einsum("ij,ij->i", ac, ap)
    bp = pt[None, :] - b
    d3 = np.einsum("ij,ij->i", ab, bp)
    d4 = np.einsum("ij,ij->i", ac, bp)
    cp = pt[None, :] - c
    d5 = np.einsum("ij,ij->i", ab, cp)
    d6 = np.einsum("ij,ij->i", ac, cp)

    # Vertex/edge/interior closest point
    best_sq = np.full(tris.shape[0], np.inf, dtype=np.float64)
    # Vertex A
    m = (d1 <= 0) & (d2 <= 0)
    if np.any(m): best_sq[m] = np.einsum("ij,ij->i", ap[m], ap[m])
    # Vertex B
    m = (d3 >= 0) & (d4 <= d3)
    if np.any(m): best_sq[m] = np.minimum(best_sq[m], np.einsum("ij,ij->i", bp[m], bp[m]))
    # Edge AB
    vc = d1 * d4 - d3 * d2
    m = (vc <= 0) & (d1 >= 0) & (d3 <= 0) & np.isinf(best_sq)
    if np.any(m):
        v = d1[m] / (d1[m] - d3[m])
        diff = ap[m] - ab[m] * v[:, None]
        best_sq[m] = np.einsum("ij,ij->i", diff, diff)
    # Vertex C
    m = (d6 >= 0) & (d5 <= d6) & np.isinf(best_sq)
    if np.any(m): best_sq[m] = np.einsum("ij,ij->i", cp[m], cp[m])
    # Edge AC
    vb = d5 * d2 - d1 * d6
    m = (vb <= 0) & (d2 >= 0) & (d6 <= 0) & np.isinf(best_sq)
    if np.any(m):
        w = d2[m] / (d2[m] - d6[m])
        diff = ap[m] - ac[m] * w[:, None]
        best_sq[m] = np.einsum("ij,ij->i", diff, diff)
    # Edge BC
    va = d3 * d6 - d5 * d4
    m = (va <= 0) & ((d4 - d3) >= 0) & ((d5 - d6) >= 0) & np.isinf(best_sq)
    if np.any(m):
        w = (d4[m] - d3[m]) / ((d4[m] - d3[m]) + (d5[m] - d6[m]))
        diff = bp[m] - (c[m] - b[m]) * w[:, None]
        best_sq[m] = np.einsum("ij,ij->i", diff, diff)
    # Interior face
    m = np.isinf(best_sq)
    if np.any(m):
        denom = 1.0 / np.maximum(1e-30, va[m] + vb[m] + vc[m])
        v2 = vb[m] * denom
        w2 = vc[m] * denom
        diff = ap[m] - ab[m] * v2[:, None] - ac[m] * w2[:, None]
        best_sq[m] = np.einsum("ij,ij->i", diff, diff)
    return float(math.sqrt(max(0.0, float(best_sq.min()))))

def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--ifc", required=True)
    ap.add_argument("--native-capture", required=True)
    ap.add_argument("--out", required=True)
    ap.add_argument("--threads", type=int, default=6)
    ap.add_argument("--tol-ft", type=float, default=0.01)
    args = ap.parse_args()

    native = json.loads(Path(args.native_capture).read_text())
    ifc_sha = sha256_file(args.ifc)
    sha_matched = bool(native.get("externalFileSha256")) and native["externalFileSha256"].lower() == ifc_sha.lower()

    if not sha_matched:
        out = {"verdict": "SourceHashMismatch", "sourceHashMatched": False, "projectCode": native.get("projectCode")}
        Path(args.out).write_text(json.dumps(out, indent=2))
        print(json.dumps(out, indent=2))
        return

    wanted_gids = {e["ifcGlobalId"] for e in native["elements"] if e.get("ifcGlobalId")}
    model = ifcopenshell.open(args.ifc)
    targets = [p for p in model.by_type("IfcProduct") if getattr(p, "GlobalId", None) in wanted_gids]
    settings = ifcopenshell.geom.settings()
    settings.set("use-world-coords", True)
    settings.set("disable-opening-subtractions", False)

    ios_tris = {}
    if targets:
        it = ifcopenshell.geom.iterator(settings, model, args.threads, include=targets)
        if it.initialize():
            while True:
                shape = it.get()
                verts = np.asarray(shape.geometry.verts, dtype=np.float64)
                faces = np.asarray(shape.geometry.faces, dtype=np.int32)
                if verts.size >= 9 and faces.size >= 3:
                    pts_ft = verts.reshape(-1, 3) / METERS_PER_FOOT
                    tris = pts_ft[faces.reshape(-1, 3)]
                    ios_tris.setdefault(shape.guid, []).append(tris)
                if not it.next():
                    break

    to_host = native["toHostMatrix"]
    aabb_errs = []
    surf_dists = []
    dxs, dys, dzs = [], [], []
    matched = 0
    missing = 0

    for ne in native["elements"]:
        gid = ne.get("ifcGlobalId")
        if not gid or gid not in ios_tris:
            missing += 1
            continue
        matched += 1
        tris_local = np.concatenate(ios_tris[gid], axis=0)
        pts_host = apply_frame(tris_local.reshape(-1, 3), to_host).reshape(-1, 3, 3)
        dmin = pts_host.reshape(-1, 3).min(axis=0)
        dmax = pts_host.reshape(-1, 3).max(axis=0)
        nb = ne["hostBox"]
        err = max(abs(dmin[0] - nb[0]), abs(dmin[1] - nb[1]), abs(dmin[2] - nb[2]),
                  abs(dmax[0] - nb[3]), abs(dmax[1] - nb[4]), abs(dmax[2] - nb[5]))
        aabb_errs.append(float(err))
        dxs.append(0.5 * ((dmin[0] + dmax[0]) - (nb[0] + nb[3])))
        dys.append(0.5 * ((dmin[1] + dmax[1]) - (nb[1] + nb[4])))
        dzs.append(0.5 * ((dmin[2] + dmax[2]) - (nb[2] + nb[5])))

        sv = ne.get("sampledHostVertices") or []
        for i in range(0, len(sv) - 2, 3):
            pt = np.array([sv[i], sv[i + 1], sv[i + 2]], dtype=np.float64)
            surf_dists.append(point_to_tris_min_dist(pt, pts_host))

    a = np.asarray(aabb_errs, dtype=np.float64)
    s = np.asarray(surf_dists, dtype=np.float64)
    a_frac = float(np.mean(a <= args.tol_ft)) if a.size else None
    s_frac = float(np.mean(s <= args.tol_ft)) if s.size else None
    cov = matched / max(1, len(wanted_gids))

    verdict = "VerifiedWithinTolerance"
    if cov < 0.995:
        verdict = "IncompleteCoverage"
    elif (a_frac is not None and a_frac < 0.99) or (s_frac is not None and s_frac < 0.99):
        verdict = "GeometryMismatch"

    out = {
        "engine": "ifcopenshell",
        "ifcopenshellVersion": ifcopenshell.version,
        "verdict": verdict,
        "projectCode": native.get("projectCode"),
        "sourceHashMatched": True,
        "nativeElementsWithGuid": len(wanted_gids),
        "matchedByIfcGuid": matched,
        "missingInIfcOpenShell": missing,
        "coverageFraction": round(cov, 6),
        "aabbErrorFt": {
            "p50": round(float(np.percentile(a, 50)), 6) if a.size else None,
            "p95": round(float(np.percentile(a, 95)), 6) if a.size else None,
            "p99": round(float(np.percentile(a, 99)), 6) if a.size else None,
            "max": round(float(a.max()), 6) if a.size else None,
            "withinTolFraction": round(a_frac, 6) if a_frac is not None else None,
        },
        "surfaceDistFt": {
            "verticesChecked": int(s.size),
            "p50": round(float(np.percentile(s, 50)), 6) if s.size else None,
            "p95": round(float(np.percentile(s, 95)), 6) if s.size else None,
            "max": round(float(s.max()), 6) if s.size else None,
            "withinTolFraction": round(s_frac, 6) if s_frac is not None else None,
        },
        "medianCentroidDeltaFt": [round(float(np.median(dxs)), 6), round(float(np.median(dys)), 6), round(float(np.median(dzs)), 6)] if dxs else None,
    }
    Path(args.out).parent.mkdir(parents=True, exist_ok=True)
    Path(args.out).write_text(json.dumps(out, indent=2))
    print(json.dumps(out, indent=2))

if __name__ == "__main__":
    main()
