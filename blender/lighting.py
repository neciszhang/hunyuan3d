"""Three-point area rig, in scene units, linear RGB and watts."""
import bpy
from mathutils import Vector
from math import isfinite

DEFAULT = [[[-3,-4,7],260,5,[1,.94,.84]],[[4,-3,4],160,5,[.91,.95,1]],[[0,4,5],160,4,[1,.94,.84]]]

def vector(values, length, bounded=False):
    if len(values) != length or not all(isfinite(x) and (not bounded or 0 <= x <= 1) for x in values):
        raise ValueError("Invalid vector or linear color")
    return Vector(values)

def rig(scene, style, keep):
    for name in keep:
        if scene.objects[name].type != 'LIGHT':
            raise ValueError("Expected light: " + name)
    for obj in scene.objects:
        if obj.type == 'LIGHT':
            obj.hide_render = obj.name not in keep
    if not scene.world:
        scene.world = bpy.data.worlds.new('Studio')
    world = scene.world
    if not world.node_tree:
        world.use_nodes = True
    tree = world.node_tree
    output = tree.get_output_node('CYCLES')
    surface = output.inputs['Surface']
    bg = surface.links[0].from_node if surface.links else None
    if not bg or bg.type != 'BACKGROUND':
        raise ValueError('Use a World Background connected to Surface')
    strength = style.get('strength', .32)
    if not (0 <= strength <= 1000):
        raise ValueError('Invalid world strength')
    for inp, val in zip(bg.inputs, [vector(style.get('ambient',[1,.95,.86,1]),4,True), strength]):
        for link in list(inp.links):
            tree.links.remove(link)
        inp.default_value = val
    target = vector(style.get('target',[0,0,1.5]),3)
    collection = bpy.data.collections.new("Studio.Lights")
    scene.collection.children.link(collection)
    names = []
    for i,(loc,power,size,color) in enumerate(style.get('lights',DEFAULT)):
        direction = target - vector(loc,3)
        if not (direction.length and 0 < power <= 1e7 and 0 < size <= 1e4):
            raise ValueError('Invalid area light direction, energy or size')
        label = ('Key','Fill','Rim')[i] if i < 3 else str(i)
        data = bpy.data.lights.new('Studio.'+label,'AREA')
        data.energy, data.shape, data.size, data.color = power,'DISK',size,vector(color,3,True)
        obj = bpy.data.objects.new(data.name,data)
        collection.objects.link(obj)
        obj.location = loc
        obj.rotation_euler = direction.to_track_quat('-Z','Y').to_euler()
        names.append(obj.name)
    view = scene.view_settings
    view.view_transform = 'AgX'
    view.look = style.get('look','AgX - Medium High Contrast')
    view.exposure = style.get('exposure',1)
    return names
