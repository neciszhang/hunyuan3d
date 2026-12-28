"""Background-only, isolated, selected-to-active Cycles detail transfer."""

import hashlib
import json
import math
import sys
from pathlib import Path

import bpy
import numpy as np


def sha(path):
    h = hashlib.sha256()
    with path.open("rb") as f:
        for block in iter(lambda: f.read(1 << 20), b""):
            h.update(block)
    return h.hexdigest()


def check(condition, reason):
    if not condition:
        raise ValueError(reason)


def run(config, out):
    check(
        bpy.app.background and not bpy.data.is_dirty,
        "Start in a fresh background process",
    )
    q = json.loads(config.read_text())
    source = (config.parent / q["input"]).resolve(strict=True)
    check(Path(bpy.data.filepath).resolve() == source, "Loaded file differs from input")
    check(not out.exists(), "Use a new output directory")
    before = sha(source)
    res = q.get("resolution", 1024)
    margin = q.get("margin", 8)
    samples = q.get("samples", 16)
    check(type(res) == int and 32 <= res <= 1024, "Resolution outside 32..1024")
    check(
        type(margin) == int
        and 0 <= margin < res / 2
        and type(samples) == int
        and samples > 0,
        "Invalid margin/samples",
    )
    maps = q.get("maps", ["NORMAL", "AO"])
    check(
        isinstance(maps, list)
        and maps
        and set(maps) <= {"NORMAL", "AO", "BASE_COLOR"}
        and len(set(maps)) == len(maps),
        "Invalid map set",
    )
    high = q["high"]
    low = q["low"]
    check(
        isinstance(high, list)
        and high
        and low not in high
        and len(high) == len(set(high)),
        "Use distinct high and low names",
    )
    cage = float(q["extrusion"])
    distance = float(q["distance"])
    check(
        0 < cage < math.inf and 0 < distance < math.inf,
        "Specify positive finite projection distances",
    )
    s = bpy.context.scene
    s.frame_set(q.get("frame", 1))

    def mesh(name):
        o = bpy.context.view_layer.objects.get(name)
        check(
            o
            and o.type == "MESH"
            and o.visible_get()
            and not o.hide_render
            and o.data.polygons,
            "Expected visible mesh " + name,
        )
        check(
            not o.data.shape_keys
            and not o.find_armature()
            and not o.animation_data
            and not o.data.animation_data
            and not o.constraints,
            "Use a static evaluated copy for " + name,
        )
        check(
            not any(m.show_render or m.show_viewport for m in o.modifiers),
            "Apply modifiers on a staging copy for " + name,
        )
        return o

    sources = [mesh(n) for n in high]
    target = mesh(low)
    uv = target.data.uv_layers.active
    check(uv and uv.active_render, "Activate the target render UV")
    co = np.empty(len(target.data.loops) * 2, "f")
    uv.data.foreach_get("uv", co)
    check(
        np.isfinite(co).all() and co.min() >= -1e-5 and co.max() <= 1.00001,
        "Require single tile UVs",
    )
    co = co.reshape(-1, 2)
    target.data.calc_loop_triangles()
    loops = np.empty(3 * len(target.data.loop_triangles), "i")
    target.data.loop_triangles.foreach_get("loops", loops)
    a, b, c = co[loops.reshape(-1, 3)].transpose(1, 0, 2)
    area = (b[:, 0] - a[:, 0]) * (c[:, 1] - a[:, 1]) - (b[:, 1] - a[:, 1]) * (
        c[:, 0] - a[:, 0]
    )
    check((abs(area) > 1e-12).all(), "Degenerate target UV triangles")
    # Keep AO local to the selected meshes. Changes stay in this process.
    for o in s.objects:
        if o not in sources and o != target and o.type not in ("LIGHT", "CAMERA"):
            o.hide_render = True
    target.data = target.data.copy()
    target.data.materials.clear()
    mat = bpy.data.materials.new("DetailTarget")
    if not mat.node_tree:
        mat.use_nodes = True
    target.data.materials.append(mat)
    for f in target.data.polygons:
        f.material_index = 0
    nodes = mat.node_tree.nodes
    tex = nodes.new("ShaderNodeTexImage")
    nodes.active = tex
    bpy.ops.object.select_all(action="DESELECT")
    for o in sources + [target]:
        o.select_set(True)
    bpy.context.view_layer.objects.active = target
    check(
        set(bpy.context.selected_objects) == set(sources + [target]),
        "Check selection locks",
    )
    s.render.engine = "CYCLES"
    s.cycles.device = "CPU"
    s.cycles.samples = samples
    s.render.image_settings.file_format = "PNG"
    s.render.image_settings.color_depth = "16"
    s.render.image_settings.color_mode = "RGB"
    report = {
        "inputSha256": before,
        "config": q,
        "frame": s.frame_current,
        "uv": uv.name,
        "blender": bpy.app.version_string,
        "resolution": res,
        "margin": margin,
        "samples": samples,
        "maps": {},
        "review": "pending",
    }
    out.mkdir(parents=True)
    for kind in sorted(maps, key=lambda k: k == "BASE_COLOR"):
        # Work on private copies only, after the geometry passes.
        if kind == "BASE_COLOR":
            for obj in sources:
                obj.data = obj.data.copy()
                check(len(obj.material_slots), "High mesh needs a material")
                for slot in obj.material_slots:
                    check(
                        slot.material and slot.material.node_tree,
                        "Missing source shader",
                    )
                    mat = slot.material.copy()
                    slot.material = mat
                    tree = mat.node_tree
                    output = tree.get_output_node("CYCLES")
                    check(
                        output and output.inputs["Surface"].is_linked, "Missing surface"
                    )
                    shader = output.inputs["Surface"].links[0].from_node
                    check(
                        shader.type == "BSDF_PRINCIPLED",
                        "Require direct Principled surface",
                    )
                    color = shader.inputs["Base Color"]
                    emit = tree.nodes.new("ShaderNodeEmission")
                    if color.is_linked:
                        tree.links.new(color.links[0].from_socket, emit.inputs["Color"])
                    else:
                        emit.inputs["Color"].default_value = color.default_value
                    tree.links.new(emit.outputs[0], output.inputs["Surface"])
        im = bpy.data.images.new(
            "Detail_" + kind, width=res, height=res, alpha=False, float_buffer=True
        )
        im.colorspace_settings.name = "sRGB" if kind == "BASE_COLOR" else "Non-Color"
        tex.image = im
        done = bpy.ops.object.bake(
            type="EMIT" if kind == "BASE_COLOR" else kind,
            target="IMAGE_TEXTURES",
            save_mode="INTERNAL",
            use_selected_to_active=True,
            use_clear=True,
            use_cage=True,
            cage_object="",
            cage_extrusion=cage,
            max_ray_distance=distance,
            margin=margin,
            margin_type="EXTEND",
            uv_layer=uv.name,
            normal_space="TANGENT",
            normal_r="POS_X",
            normal_g="POS_Y",
            normal_b="POS_Z",
        )
        check("FINISHED" in done, "Bake cancelled")
        buf = np.empty(res * res * 4, "f")
        im.pixels.foreach_get(buf)
        rgb = buf.reshape(-1, 4)[:, :3]
        check(np.isfinite(rgb).all() and np.max(rgb) > 0, "Empty or invalid output")
        file = out / (kind.lower() + ".png")
        im.file_format = "PNG"
        im.save(filepath=str(file))
        if kind == "NORMAL":
            check(float(np.max(rgb[:, 2])) > 0.55, "No usable tangent normals")
        check(file.is_file(), "No saved image")
        report["maps"][kind] = {
            "sha256": sha(file),
            "range": [float(rgb.min()), float(rgb.max())],
            "bitDepth": file.read_bytes()[24],
            "variation": float(np.max(np.std(rgb.astype("d"), axis=0))),
        }
    check(sha(source) == before, "Source changed during bake")
    (out / "detail.json").write_text(
        json.dumps(report, indent=2, ensure_ascii=False) + "\n"
    )


if __name__ == "__main__":
    run(*[Path(p).resolve() for p in sys.argv[sys.argv.index("--") + 1 :]])
