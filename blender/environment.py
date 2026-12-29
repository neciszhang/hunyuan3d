"""Bake a packed direct-light response atlas from evaluated meshes, in Blender space."""
import bpy
import json
import math
import sys
from pathlib import Path
from mathutils import Vector
from mathutils.bvhtree import BVHTree

path, output = map(Path, sys.argv[sys.argv.index('--')+1:])
job = json.loads(path.read_text())
out = output
out.mkdir(parents=True, exist_ok=False)
scene = bpy.context.scene
scene.frame_set(job.get('frame', 1))
graph = bpy.context.evaluated_depsgraph_get()
nodes = job['nodes']
grid = math.ceil(math.sqrt(len(nodes)))
size = job.get('size', 1024)
tile = size // grid
pad = 6
sun = Vector(job['sun']).normalized()
lamps = job['lamps']
verts, faces, normals, uvs, owners, casters, tiles = [], [], [], [], [], [], {}
for i, name in enumerate(nodes):
    obj = scene.objects[name].evaluated_get(graph)
    mesh = obj.to_mesh()
    mesh.calc_loop_triangles()
    layer = mesh.uv_layers.active.data
    matrix = obj.matrix_world
    normal = matrix.to_3x3().inverted().transposed()
    base = len(verts)
    verts.extend(matrix @ v.co for v in mesh.vertices)
    normals.extend((normal @ v.normal).normalized() for v in mesh.vertices)
    owners.extend([name]*len(mesh.vertices))
    scale = (tile-2*pad)/size
    x, y = (i % grid*tile+pad)/size, (i//grid*tile+pad)/size
    tiles[name] = [x,y,scale]
    for tri in mesh.loop_triangles:
        face = tuple(base+j for j in tri.vertices)
        faces.append(face)
        if name not in job.get('moving', []):
            casters.append(face)
        for loop in tri.loops:
            u,v = layer[loop].uv
            if min(u,v)<-.002 or max(u,v)>1.002:
                raise ValueError('Atlas requires UV0 in 0..1: '+name)
            uvs.extend((x+scale*u,1-y-scale*(1-v)))
    obj.to_mesh_clear()
tree = BVHTree.FromPolygons(verts, casters, all_triangles=True) if casters else None
colors = []
eps = job.get('bias',.009)
for v,n,name in zip(verts,normals,owners):
    origin = v + n*eps
    def response(direction, distance):
        diffuse = max(0,n.dot(direction))
        if diffuse and tree and tree.ray_cast(origin,direction,distance)[0] is not None:
            diffuse *= .09
        return diffuse
    rgb = [response(sun,1e5)]
    for lamp in lamps:
        ray = Vector(lamp['position'])-v
        d = ray.length
        if name == lamp['node']:
            lo, hi = lamp.get('height',[-1e8,-1e7])
            rgb.append(min(1,max(0,(v.z-lo)/(hi-lo))))
        else:
            decay = max(0,1-d/lamp['range'])**2
            rgb.append(decay*(.17+.83*response(ray.normalized(),max(eps,d-lamp['radius']))) if decay else 0)
    colors.extend((*rgb,1.))
mesh = bpy.data.meshes.new('Light receivers')
mesh.from_pydata(verts,[],faces)
mesh.uv_layers.new(name='Atlas').data.foreach_set('uv',uvs)
mesh.color_attributes.new('response','FLOAT_COLOR','POINT').data.foreach_set('color',colors)
obj = bpy.data.objects.new(mesh.name,mesh)
scene.collection.objects.link(obj)
bpy.ops.object.select_all(action='DESELECT')
obj.select_set(True)
bpy.context.view_layer.objects.active=obj
mat=bpy.data.materials.new('Response')
mat.use_nodes=True
mesh.materials.append(mat)
tree=mat.node_tree
attr=tree.nodes.new('ShaderNodeVertexColor')
attr.layer_name='response'
em=tree.nodes.new('ShaderNodeEmission')
tree.links.new(attr.outputs[0],em.inputs[0])
tree.links.new(em.outputs[0],tree.get_output_node('ALL').inputs[0])
image=bpy.data.images.new('LightAtlas',width=size,height=size,alpha=False)
image.colorspace_settings.name='Non-Color'
texture=tree.nodes.new('ShaderNodeTexImage')
texture.image=image
tree.nodes.active=texture
scene.render.engine='CYCLES'
scene.cycles.samples=1
scene.render.bake.margin=pad-1
scene.render.bake.margin_type='EXTEND'
scene.render.bake.use_selected_to_active=False
bpy.ops.object.bake(type='EMIT')
image.file_format='PNG'
image.filepath_raw=str(out/'light.png')
image.save()
data=dict(schemaVersion=1,atlas='light.png',tiles=tiles,lamps=[l['node'] for l in lamps],
          presets=job['presets'],transitionDuration=job['transitionDuration'],default='afternoon')
(out/'environment.json').write_text(json.dumps(data,indent=2,ensure_ascii=False))
