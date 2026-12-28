"""Bake explicit static meshes without saving or modifying the source .blend."""
import bpy
import hashlib
import json
import os
from pathlib import Path
import shutil
import sys
import numpy as np

state, output = map(Path, sys.argv[sys.argv.index('--') + 1:])
q = json.loads(state.read_text())

def sha(path):
    h = hashlib.sha256()
    with open(path, 'rb') as f:
        for block in iter(lambda: f.read(1024 * 1024), b''):
            h.update(block)
    return h.hexdigest()

def save_report(data):
    p = output / 'bake-report.json.tmp'
    p.write_text(json.dumps(data, ensure_ascii=False, indent=2) + '\n')
    os.replace(p, output / 'bake-report.json')

if sha(q['input']) != q['sourceSha256']:
    raise RuntimeError('Source changed since preflight')
bpy.ops.wm.open_mainfile(filepath=q['input'])
s = bpy.context.scene
s.render.engine = 'CYCLES'
s.cycles.device = 'CPU'
if q['device'] != 'CPU':
    prefs = bpy.context.preferences.addons['cycles'].preferences
    prefs.compute_device_type = q['device']
    prefs.get_devices()
    devices = [d for d in prefs.devices if d.type == q['device']]
    if not devices:
        raise RuntimeError('Requested compute device is unavailable; no silent fallback')
    for d in prefs.devices:
        d.use = d in devices
    s.cycles.device = 'GPU'
s.cycles.samples = q['samples']
s.render.bake.use_clear = True
s.render.bake.use_selected_to_active = False
s.render.bake.margin = q['margin']
s.render.bake.margin_type = 'EXTEND'
s.view_settings.view_transform = 'Standard'
s.view_settings.look = 'None'
s.view_settings.exposure = 0
s.view_settings.gamma = 1
s.render.image_settings.file_format = 'PNG'
s.render.image_settings.color_depth = '8'
s.render.image_settings.color_mode = 'RGBA'
objects = []
# Preflight the entire explicit set before producing a map.
for name in q['objects']:
    o = s.objects.get(name)
    if not o or o.type != 'MESH' or o.hide_render or not o.visible_get():
        raise RuntimeError('Expected visible mesh: ' + name)
    if o.modifiers or not o.data.uv_layers.active or not o.data.materials:
        raise RuntimeError('Requires static mesh without modifiers, an active UV and materials: ' + name)
    if o.data.shape_keys or o.animation_data:
        raise RuntimeError('Animated/deformed meshes require a dedicated baking workflow: ' + name)
    for slot in o.material_slots:
        original = slot.material
        if not original or not original.use_nodes:
            raise RuntimeError('Node material required: ' + name)
        mat = original.copy()
        slot.material = mat
        uv = mat.node_tree.nodes.new('ShaderNodeUVMap')
        uv.uv_map = o.data.uv_layers.active.name
        for n in list(mat.node_tree.nodes):
            if n.type == 'TEX_IMAGE' and not n.inputs['Vector'].is_linked:
                mat.node_tree.links.new(uv.outputs[0], n.inputs['Vector'])
            if n.type == 'NORMAL_MAP' and not n.uv_map:
                n.uv_map = uv.uv_map
            if n.type in {'GROUP', 'BSDF_TRANSPARENT', 'BSDF_GLASS', 'BSDF_REFRACTION'}:
                raise RuntimeError('Opaque explicit node materials only: ' + name)
            if n.type == 'BSDF_PRINCIPLED':
                alpha = n.inputs['Alpha']
                if alpha.is_linked or alpha.default_value != 1:
                    raise RuntimeError('Alpha reconstruction is not supported: ' + name)
                if q['recipe'] == 'diffuse-emission':
                    for key in ['Metallic', 'Transmission Weight']:
                        if n.inputs[key].is_linked or n.inputs[key].default_value != 0:
                            raise RuntimeError('Diffuse recipe cannot preserve metallic/transmission materials: ' + name)
    objects.append(o)
report_path = output / 'bake-report.json'
report = json.loads(report_path.read_text()) if report_path.exists() else {
    'schema': 'hunyuan-bake-report.v1', 'fingerprint': q['fingerprint'],
    'blenderVersion': bpy.app.version_string, 'maps': {},
    'colorManagement': 'linear float accumulation -> Standard/sRGB PNG, exposure 0, gamma 1',
    'limitations': ['Static opaque meshes only. Does not export a GLB or certify visual fidelity.',
                    'Diffuse-emission omits specular/transmission; compare source and baked views.',
                    'Source materials and lighting stay active throughout; no denoising is implied.']}
if report['fingerprint'] != q['fingerprint'] or report['blenderVersion'] != bpy.app.version_string:
    raise RuntimeError('Resume requires identical source, settings and Blender version')
dependencies = {}
for im in bpy.data.images:
    if im.source not in {'FILE', 'GENERATED', 'VIEWER'}:
        raise RuntimeError('Image sequences/movies require a dedicated frame-aware workflow')
    if im.source == 'FILE' and not im.packed_file and im.filepath:
        p = Path(bpy.path.abspath(im.filepath, library=im.library)).resolve()
        dependencies[str(p)] = sha(p)
for library in bpy.data.libraries:
    p = Path(bpy.path.abspath(library.filepath)).resolve()
    dependencies[str(p)] = sha(p)
if 'dependencies' in report and report['dependencies'] != dependencies:
    raise RuntimeError('External textures/libraries changed; use a new output directory')
report['dependencies'] = dependencies
report['status'] = 'running'
save_report(report)
for index, o in enumerate(objects):
    name = o.name
    filename = f'{index:03d}.png'
    path = output / filename
    cached = report['maps'].get(name)
    if cached and path.exists() and cached['sha256'] == sha(path):
        print('REUSE', name, flush=True)
        continue
    # Peak float accumulation buffers plus image, not a promise about total Blender/swap usage.
    required = q['resolution'] ** 2 * 16 * 4 + 64 * 1024 ** 2
    if shutil.disk_usage(output).free < required:
        raise RuntimeError('Insufficient free disk for bake intermediates; completed maps are resumable')
    bpy.ops.object.select_all(action='DESELECT')
    o.select_set(True)
    bpy.context.view_layer.objects.active = o
    im = bpy.data.images.new('CLI bake target', width=q['resolution'], height=q['resolution'], alpha=True, float_buffer=True)
    im.colorspace_settings.name = 'Linear Rec.709'
    targets = []
    try:
        for mat in o.data.materials:
            node = mat.node_tree.nodes.new('ShaderNodeTexImage')
            node.image = im
            mat.node_tree.nodes.active = node
            targets.append((mat, node))
        if q['recipe'] == 'diffuse-emission':
            bpy.ops.object.bake(type='DIFFUSE', pass_filter={'DIRECT', 'INDIRECT', 'COLOR'})
            summed = np.empty(len(im.pixels), dtype=np.float32)
            im.pixels.foreach_get(summed)
            bpy.ops.object.bake(type='EMIT')
            emitted = np.empty_like(summed)
            im.pixels.foreach_get(emitted)
            summed.reshape(-1, 4)[:, :3] += emitted.reshape(-1, 4)[:, :3]
            summed.reshape(-1, 4)[:, 3] = 1
            im.pixels.foreach_set(summed)
            im.update()
            del summed, emitted
        elif q['recipe'] == 'albedo':
            bpy.ops.object.bake(type='DIFFUSE', pass_filter={'COLOR'})
        else:
            bpy.ops.object.bake(type='COMBINED', pass_filter={'DIRECT','INDIRECT','COLOR','DIFFUSE','GLOSSY','TRANSMISSION','EMIT'})
        temp = output / (filename + '.tmp.png')
        im.save_render(filepath=str(temp), scene=s)
        os.replace(temp, path)
        report['maps'][name] = {'file': filename, 'sha256': sha(path), 'uv': o.data.uv_layers.active.name,
                               'width': q['resolution'], 'height': q['resolution'], 'recipe': q['recipe']}
        save_report(report)
        print('BAKED', name, flush=True)
    finally:
        for mat, node in targets:
            mat.node_tree.nodes.remove(node)
        bpy.data.images.remove(im)
if sha(q['input']) != q['sourceSha256']:
    raise RuntimeError('Source changed while baking; do not mix outputs')
for filename, digest in dependencies.items():
    if sha(filename) != digest:
        raise RuntimeError('External input changed during baking: ' + filename)
report['status'] = 'complete'
save_report(report)
print('BAKE_COMPLETE', flush=True)
