"""Apply requested departments in a fresh Blender process, save a separate editable file."""
import json, sys
from pathlib import Path
import bpy
sys.path.insert(0,str(Path(__file__).parent))
from lighting import rig
from animation import retime, author

config, dest, mode = sys.argv[sys.argv.index('--')+1:]
q = json.loads(Path(config).read_text())
out = Path(dest)
scene = bpy.context.scene
if Path(bpy.data.filepath).resolve() != (Path(config).parent / q['input']).resolve():
    raise ValueError("Unexpected input")
report = dict(fps=scene.render.fps/scene.render.fps_base)
if mode in ('direct','lighting') and 'lighting' in q:
    style = q['lighting']
    keep = style.get('keepLights',[])
    report['lighting'] = dict(created=rig(scene,style,keep), kept=keep, style=style)
if mode in ('direct','animation') and 'animation' in q:
    motion = q['animation']
    if isinstance(motion,dict):
        if motion.get('loops'):
            report['loops'] = author(motion['loops'])
        if motion.get('retime'):
            report['animation'] = retime(motion['retime'])
    else:
        report['animation'] = retime(motion)
if len(report)==1:
    raise ValueError("No matching department")
scene.frame_set(q.get('frame',scene.frame_current))
out.mkdir(parents=True)
if 'FINISHED' not in bpy.ops.wm.save_as_mainfile(filepath=str(out/'scene.blend'),copy=True,relative_remap=True):
    raise RuntimeError('Save failed')
(out/'direction.json').write_text(json.dumps(report,indent=2))
