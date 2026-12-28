"""One disposable process per material variant. All paths except output are read only."""
import bpy,sys,json,re,hashlib
from pathlib import Path
from mathutils import Vector
import numpy as np

cfg,out,variant,resume=sys.argv[sys.argv.index('--')+1:]
q=json.loads(Path(cfg).read_text())
src=Path(bpy.data.filepath).resolve()
if src!=(Path(cfg).parent/q['input']).resolve():raise ValueError('Input mismatch')
s=bpy.context.scene
s.frame_set(q.get('frame',1))
def sha(path):return hashlib.sha256(path.read_bytes()).hexdigest()
def check(cond,msg):
 if not cond:raise ValueError(msg)
spec=q['objects'];check(isinstance(spec,dict) and spec,'Expected named objects')
meshes=[s.objects[name] for name in spec]
pairs=q.get('motionPairs',[])
for pair in pairs:
 check(len(pair)==2 and len(set(pair))==2 and all(n in s.objects for n in pair),'Invalid motion pair')
for o in meshes:
 check(o.type=='MESH' and o.data.uv_layers.active and o.data.uv_layers.active.active_render,'Missing active render UV '+o.name)
 check(len(o.material_slots)>0,'Missing material '+o.name)
 for slot in o.material_slots:
  check(slot.material and slot.material.node_tree,'Expected node material')
  mat=slot.material.copy();slot.link='OBJECT';slot.material=mat
  output=mat.node_tree.get_output_node('CYCLES')
  check(output and output.inputs['Surface'].is_linked and output.inputs['Surface'].links[0].from_node.type=='BSDF_PRINCIPLED','Use direct Principled source, before runtime shader switches')
ids=[row['id'] for row in spec.values()]
check(len(set(ids))==len(ids) and all(re.fullmatch('[A-Za-z0-9_-]+',v) for v in ids),'Invalid/duplicate output IDs')
style=q.get('style',{})
if variant=='clay':
 for o in s.objects:
  if o.type=='LIGHT':o.hide_render=o.name not in q.get('keepLights',[])
 if not s.world:s.world=bpy.data.worlds.new('World')
 if not s.world.node_tree:s.world.use_nodes=True
 bg=next(n for n in s.world.node_tree.nodes if n.type=='BACKGROUND')
 for inp,val in zip(bg.inputs,[style.get('ambient',[1,.95,.86,1]),style.get('strength',.32)]):
  for l in list(inp.links):s.world.node_tree.links.remove(l)
  inp.default_value=val
 for loc,power,size,color in style.get('lights',[[[-3,-4,7],260,5,[1,.94,.84]],[[4,-3,4],160,5,[.91,.95,1]],[[0,4,5],160,4,[1,.94,.84]]]):
  d=bpy.data.lights.new('Clay','AREA');d.energy=power;d.shape='DISK';d.size=size;d.color=color
  o=bpy.data.objects.new('Clay',d);s.collection.objects.link(o);o.location=loc;o.rotation_euler=(Vector(style.get('target',[0,0,1.5]))-o.location).to_track_quat('-Z','Y').to_euler()
 for o in meshes:
  row=spec[o.name]
  for slot in o.material_slots:
   t=slot.material.node_tree;bs=t.get_output_node('CYCLES').inputs['Surface'].links[0].from_node
   inp=bs.inputs['Base Color'];bw=t.nodes.new('ShaderNodeRGBToBW')
   if inp.is_linked:t.links.new(inp.links[0].from_socket,bw.inputs[0])
   else:bw.inputs[0].default_value=inp.default_value
   ramp=t.nodes.new('ShaderNodeValToRGB');els=ramp.color_ramp.elements
   els[0].color=style.get('dark',[.49,.32,.21,1]);els[1].position=.8;els[1].color=style.get('light',[.92,.77,.59,1])
   t.links.new(bw.outputs[0],ramp.inputs[0]);t.links.new(ramp.outputs[0],inp)
   for key,val in [('Metallic',0),('Roughness',row.get('roughness',.48))]:
    for l in list(bs.inputs[key].links):t.links.remove(l)
    bs.inputs[key].default_value=val
   st=bs.inputs['Emission Strength']
   if 'emissionScale' in row:
    if st.is_linked:
     mul=t.nodes.new('ShaderNodeMath');mul.operation='MULTIPLY';mul.inputs[1].default_value=row['emissionScale']
     t.links.new(st.links[0].from_socket,mul.inputs[0]);t.links.new(mul.outputs[0],st)
    else:st.default_value*=row['emissionScale']
 s.view_settings.view_transform='AgX';s.view_settings.look=style.get('look','AgX - Medium High Contrast');s.view_settings.exposure=style.get('exposure',1)
s.render.engine='CYCLES';s.cycles.device='CPU'
s.render.bake.margin=q.get('margin',32);s.render.bake.margin_type='EXTEND';s.render.bake.use_clear=True;s.render.bake.use_selected_to_active=False
s.render.image_settings.file_format='PNG';s.render.image_settings.color_depth='8';s.render.image_settings.color_mode='RGB'
for name in q.get('hide',[]):s.objects[name].hide_render=True
orig={o.name:o.hide_render for o in s.objects}
out=Path(out)/variant
out.mkdir(parents=True,exist_ok=resume=='yes')
state=out/'report.json'
external={str(p):sha(p) for im in bpy.data.images if im.source=='FILE' and im.users and not im.packed_file for p in [Path(bpy.path.abspath(im.filepath))]}
key=hashlib.sha256(json.dumps([sha(src),q,external,variant,sha(Path(__file__)),bpy.app.version],sort_keys=True).encode()).hexdigest()
report=json.loads(state.read_text()) if state.exists() else dict(key=key,files={})
check(report['key']==key,'Scene, texture, recipe or Blender changed. Use new output')
for o in sorted(meshes,key=lambda x:spec[x.name]['id']):
 row=spec[o.name];id=row['id'];dst=out/(id+'.png')
 if dst.exists() and id in report['files'] and sha(dst)==report['files'][id]['sha256']:continue
 check(not dst.exists(),'Untracked or altered output '+str(dst))
 for n,h in orig.items():s.objects[n].hide_render=h
 hidden=[n for pair in pairs if o.name in pair for n in pair if n!=o.name]
 for n in hidden:s.objects[n].hide_render=True
 o.hide_render=False;bpy.ops.object.select_all(action='DESELECT');o.select_set(True);bpy.context.view_layer.objects.active=o
 target=row.get('resolution',q.get('resolution',512));size=int(target*q.get('supersample',1.5));samples=row.get('samples',q.get('samples',24))
 check(32<=target<=1024 and target<=size<=4096 and 1<=samples<=4096,'Invalid bake settings')
 s.cycles.samples=samples
 im=bpy.data.images.new('Bake',width=size,height=size,alpha=False,float_buffer=True);im.colorspace_settings.name='Linear Rec.709'
 temp=[]
 for slot in o.material_slots:
  nodes=slot.material.node_tree.nodes;n=nodes.new('ShaderNodeTexImage');n.image=im;nodes.active=n;temp.append((nodes,n))
 def bake(kind,**kwargs):
  check('FINISHED' in bpy.ops.object.bake(type=kind,**kwargs),'Bake cancelled')
  data=np.empty(size*size*4,'f');im.pixels.foreach_get(data);return data
 a=bake('DIFFUSE',pass_filter={'DIRECT','INDIRECT','COLOR'})
 if row.get('emit',True):a+=bake('EMIT')
 check(np.isfinite(a).all() and a.reshape(-1,4)[:,:3].max()>0,'Invalid or empty bake '+id)
 a[3::4]=1;im.pixels.foreach_set(a);im.update();im.scale(target,target)
 tmp=out/(id+'.part.png');im.save_render(filepath=str(tmp),scene=s);tmp.replace(dst)
 for nodes,n in temp:nodes.remove(n)
 bpy.data.images.remove(im)
 report['files'][id]=dict(sha256=sha(dst),hidden=hidden,resolution=target,samples=samples)
 tmp=state.with_suffix('.tmp');tmp.write_text(json.dumps(report,indent=2));tmp.replace(state)
 print('DONE',variant,id,flush=True)
