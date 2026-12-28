"""Read-only Blender surface checks. Run in a disposable background process."""

import json, sys
from pathlib import Path
import bpy, numpy as np
from mathutils import Vector
from mathutils.bvhtree import BVHTree


def mesh(name):
    o = bpy.context.scene.objects[name].evaluated_get(
        bpy.context.evaluated_depsgraph_get()
    )
    if o.type != "MESH" or not o.data.polygons:
        raise ValueError(name)
    return o


def points(o):
    return np.array([o.matrix_world @ v.co for v in o.data.vertices])


def tree(o):
    return BVHTree.FromPolygons(
        points(o).tolist(), [p.vertices[:] for p in o.data.polygons]
    )


def inside(p, q):
    return ((p >= q["min"]) & (p <= q["max"])).all(axis=-1)


def uv(q):
    o = mesh(q["mesh"])
    m = o.data
    m.calc_loop_triangles()
    layer = m.uv_layers.active
    if not layer or not layer.active_render:
        raise ValueError("Require active render UV")
    p = points(o)[[t.vertices[:] for t in m.loop_triangles]]
    u = np.array([v.uv[:] for v in layer.data])[[t.loops[:] for t in m.loop_triangles]]
    mask = inside(p.mean(1), q)
    if not mask.any():
        raise ValueError("Empty UV region")
    a, b, c = p[mask].transpose(1, 0, 2)
    v, w, z = u[mask].transpose(1, 0, 2)
    e = b - a
    f = c - a
    d = w - v
    h = z - v
    area = np.linalg.norm(np.cross(e, f), axis=1)
    det = d[:, 0] * h[:, 1] - d[:, 1] * h[:, 0]
    good = (area > 1e-12) & (abs(det) > 1e-12)
    # Jacobian up to scalar 1/det. Singular value ratio cancels the scalar.
    j = np.stack(
        (e * h[:, 1, None] - f * d[:, 1, None], f * d[:, 0, None] - e * h[:, 0, None]),
        axis=2,
    )
    sv = np.linalg.svd(j[good], compute_uv=False)
    ratio = sv[:, 0] / np.maximum(sv[:, 1], 1e-20)
    bad = ~good
    bad[good] = ratio > q["threshold"]
    return dict(
        triangles=len(area),
        degenerate=int((~good).sum()),
        p95=float(np.percentile(ratio, 95)) if len(ratio) else None,
        flagged=int(bad.sum()),
        flaggedArea=float(area[bad].sum() / max(area.sum(), 1e-20)),
    )


def islands(q):
    o = mesh(q["mesh"])
    p = points(o)
    links = [[] for _ in p]
    for e in o.data.edges:
        a, b = e.vertices
        links[a].append(b)
        links[b].append(a)
    seen = set()
    sizes = []
    for i in range(len(p)):
        if i in seen:
            continue
        stack = [i]
        seen.add(i)
        group = []
        while stack:
            k = stack.pop()
            group.append(k)
            for n in links[k]:
                if n not in seen:
                    stack.append(n)
                    seen.add(n)
        if len(group) >= q.get("minVertices", 3) and inside(p[group], q).all():
            sizes.append(len(group))
    for name in q["overlays"]:
        mesh(name)
    return dict(overlays=q["overlays"], candidateSizes=sorted(sizes))


def clearance(q):
    t = tree(mesh(q["support"]))
    o = mesh(q["mesh"])
    p = points(o)
    d = Vector(q["direction"]).normalized()
    if not d.length:
        raise ValueError("Zero ray")
    gaps = []
    for a in (0.15, 0.5, 0.85):
        for b in (0.15, 0.5, 0.85):
            mix = np.full(3, 0.5)
            mix[np.argsort(np.ptp(p, axis=0))[-2:]] = [a, b]
            origin = o.closest_point_on_mesh(
                o.matrix_world.inverted() @ Vector(p.min(0) + mix * np.ptp(p, axis=0))
            )
            if not origin[0]:
                raise ValueError("Empty panel")
            gaps.append(t.ray_cast(o.matrix_world @ origin[1], d)[3])
    return dict(gaps=gaps, failed=sum(g is None or g > q["maxGap"] for g in gaps))


def contact(q):
    out = {}
    for frame in q["frames"]:
        bpy.context.scene.frame_set(frame)
        a, b = mesh(q["mesh"]), mesh(q["other"])
        ids = {i for i, j in tree(a).overlap(tree(b))}
        out[frame] = sum(
            bool(inside(np.array(a.matrix_world @ a.data.polygons[i].center), q))
            for i in ids
        )
    return out


if __name__ == "__main__":
    cfg, out = map(Path, sys.argv[sys.argv.index("--") + 1 :])
    spec = json.loads(cfg.read_text())
    scene = bpy.context.scene
    checks = dict(uv=uv, islands=islands, clearance=clearance, contact=contact)
    report = {"source": bpy.data.filepath, "checks": {}}
    for q in spec["checks"]:
        scene.frame_set(q.get("frame", 1))
        if q["name"] in report["checks"]:
            raise ValueError("Duplicate name")
        report["checks"][q["name"]] = checks[q["type"]](q)
    with out.open("x") as f:
        json.dump(report, f, indent=2, allow_nan=False)
