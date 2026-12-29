export const presets = {
  "dawn": {
    "label": "破晓",
    "ambient": [
      0.63,
      0.54,
      0.75
    ],
    "sun": [
      0.62,
      0.32,
      0.17
    ],
    "lights": [
      0.4,
      0.3
    ],
    "rain": 0,
    "sky": [
      "#504d89",
      "#ffb494"
    ],
    "disc": 0.49,
    "stars": 0.29,
    "cloud": 0.55
  },
  "afternoon": {
    "label": "午后",
    "ambient": [
      1,
      1,
      1
    ],
    "sun": [
      0,
      0,
      0
    ],
    "lights": [
      0,
      0
    ],
    "rain": 0,
    "sky": [
      "#689ad6",
      "#fff3d8"
    ],
    "disc": 0.8,
    "cloud": 0.45
  },
  "golden": {
    "label": "金色时刻",
    "ambient": [
      1,
      0.78,
      0.58
    ],
    "sun": [
      0.85,
      0.51,
      0.18
    ],
    "lights": [
      0.1,
      0.12
    ],
    "rain": 0,
    "sky": [
      "#6083b6",
      "#ffd899"
    ],
    "disc": 0.64,
    "cloud": 0.45
  },
  "sunset": {
    "label": "日落",
    "ambient": [
      0.68,
      0.32,
      0.34
    ],
    "sun": [
      1.35,
      0.58,
      0.115
    ],
    "lights": [
      0.38,
      0.25
    ],
    "rain": 0,
    "sky": [
      "#342e65",
      "#ff893c"
    ],
    "disc": 0.46,
    "cloud": 0.64
  },
  "dusk": {
    "label": "暮色",
    "ambient": [
      0.34,
      0.28,
      0.54
    ],
    "sun": [
      0.49,
      0.23,
      0.32
    ],
    "lights": [
      0.75,
      0.7
    ],
    "rain": 0,
    "sky": [
      "#252550",
      "#e78ea7"
    ],
    "stars": 0.55,
    "cloud": 0.42
  },
  "night": {
    "label": "月夜",
    "ambient": [
      0.15,
      0.19,
      0.38
    ],
    "sun": [
      0.12,
      0.19,
      0.38
    ],
    "lights": [
      1,
      1
    ],
    "rain": 0,
    "sky": [
      "#060e2c",
      "#526298"
    ],
    "disc": 0.79,
    "moon": 1,
    "stars": 1,
    "cloud": 0.24
  },
  "aurora": {
    "label": "极光",
    "ambient": [
      0.14,
      0.32,
      0.43
    ],
    "sun": [
      0.05,
      0.61,
      0.44
    ],
    "lights": [
      1,
      0.9
    ],
    "rain": 0,
    "sky": [
      "#050e2a",
      "#25657a"
    ],
    "stars": 0.93,
    "veil": 1,
    "cloud": 0.16
  },
  "nebula": {
    "label": "星云",
    "ambient": [
      0.3,
      0.19,
      0.44
    ],
    "sun": [
      0.52,
      0.18,
      0.4
    ],
    "lights": [
      1,
      1
    ],
    "rain": 0,
    "sky": [
      "#090821",
      "#504778"
    ],
    "stars": 1,
    "veil": -1,
    "cloud": 0.14
  },
  "snow": {
    "label": "初雪",
    "ambient": [
      0.84,
      0.85,
      0.91
    ],
    "sun": [
      0.48,
      0.33,
      0.21
    ],
    "lights": [
      0.24,
      0.2
    ],
    "rain": 0,
    "sky": [
      "#627fa8",
      "#ffdca4"
    ],
    "disc": 0.59,
    "cloud": 0.65,
    "snow": 0.32
  },
  "blizzard": {
    "label": "风雪",
    "ambient": [
      0.45,
      0.59,
      0.82
    ],
    "sun": [
      0.22,
      0.27,
      0.35
    ],
    "lights": [
      0.88,
      0.7
    ],
    "rain": 0,
    "sky": [
      "#445971",
      "#d5e7fa"
    ],
    "cloud": 1,
    "snow": 1
  },
  "rain": {
    "label": "雨天",
    "ambient": [
      0.38,
      0.54,
      0.66
    ],
    "sun": [
      0.015,
      0.055,
      0.095
    ],
    "lights": [
      0.58,
      0.52
    ],
    "rain": 1,
    "sky": [
      "#354d68",
      "#adc6c7"
    ],
    "cloud": 0.94
  }
};
import {writeFileSync,readFileSync,existsSync} from 'node:fs';
import {resolve,dirname,relative} from 'node:path';
import {assert} from './request.js';
const vector=(v,n,min=-Infinity)=>Array.isArray(v)&&v.length===n&&v.every(x=>Number.isFinite(x)&&x>=min);
export function checkEnvironment(job,nodes,baked=false) {
  assert((nodes.length || (baked&&!job.atlas)) && new Set(nodes).size===nodes.length,'Unique mesh names required');
  assert(job.transitionDuration>0&&Number.isFinite(job.transitionDuration),'Invalid duration');
  for(const name of new Set(['afternoon','sunset','night','rain',...Object.keys(job.presets||{})])){
    const p=job.presets?.[name];
    assert(vector(p?.ambient,3,0)&&vector(p.sun,3,0)&&vector(p.lights,2,0)&&Number.isFinite(p.rain)&&p.rain>=0&&p.rain<=1&&p.sky?.length===2&&p.sky.every(x=>/^#[0-9a-f]{6}$/i.test(x)), 'Invalid preset '+name);
    for(const key of ['cloud','disc','moon','snow','stars','veil']){
      const value=p[key];
      assert(value===undefined || (Number.isFinite(value)&&value<=1&&value>=(key==='veil'?-1:0)), 'Invalid '+key+' in '+name);
    }
  }
  if(baked&&!job.atlas){assert(Object.hasOwn(job.presets,job.default),'Invalid default');return;}
  assert(job.lamps?.length===2,'Two local light channels required');
  for(const l of job.lamps){
    assert(nodes.includes(baked?l:l.node),'Unknown lamp node');
    if(!baked) assert(vector(l.position,3)&&l.range>l.radius&&l.radius>0&&(!l.height||(vector(l.height,2)&&l.height[1]>l.height[0])),'Invalid lamp');
  }
  if(!baked){
    assert(vector(job.sun,3)&&Math.hypot(...job.sun)>0&&[512,1024,2048].includes(job.size),'Invalid sun or size');
    assert(job.nodes.length===nodes.length&&nodes.every(n=>job.nodes.includes(n)),'Manifest mesh mismatch');
  } else {
    assert(job.schemaVersion===1&&job.default==='afternoon','Invalid environment schema');
    for(const n of nodes){
      const v=job.tiles?.[n];
      assert(vector(v,3,0)&&v[2]>0&&Math.max(v[0],v[1])+v[2]<=1,'Invalid tile '+n);
    }
  }
}
export async function environment([action,file,...rest],v,{run,tool,blenderBinary,browser}){
  if(action==='init'&&!file&&!v.input){
    assert(v.out,'Provide --out preset.json');
    writeFileSync(v.out,JSON.stringify({default:'afternoon',transitionDuration:3,presets},null,2),{flag:'wx'});
    return {preset:v.out};
  }
  assert(file&&!rest.length,'Expected environment action and one input');
  if(action==='preview'){
    assert(v.out,'Provide --out screenshot.png');
    return browser(file,v.out);
  }
  const json=p=>JSON.parse(readFileSync(p,'utf8')),data=json(file),dir=dirname(resolve(file));
  const names=m=>m.assets.flatMap(a=>a.parts.map(p=>p.node));
  if(action==='init'){
    assert(v.out&&v.input,'Provide --input scene.blend and --out job.json');
    const rel=f=>relative(dirname(resolve(v.out)),resolve(f)),nodes=names(data);
    const job={input:rel(v.input),manifest:rel(file),nodes,moving:[],sun:[-1,-.32,.43],size:1024,transitionDuration:3,
      lamps:[0,1].map(()=>({node:'',position:[0,0,0],radius:.2,range:2})),presets};
    writeFileSync(v.out,JSON.stringify(job,null,2),{flag:'wx'});
    return {job:v.out,next:'Set both lamp nodes and positions in Blender world coordinates'};
  }
  if(action==='bake'){
    assert(v.out&&!existsSync(v.out),'Use a new output directory');
    checkEnvironment(data,names(json(resolve(dir,data.manifest))));
    const blend=resolve(dir,data.input);
    assert(blend.endsWith('.blend')&&existsSync(blend),'Missing blend');
    run(blenderBinary(v.blender),['--factory-startup','-b','-Y',blend,'--python-exit-code','1','-P',tool('environment'),'--',resolve(file),resolve(v.out)]);
    return {environment:resolve(v.out,'environment.json')};
  }
  assert(action==='audit','Use init, bake, audit or preview');
  const env=data.environment||data;
  if (!env.atlas) {
    checkEnvironment(env,[],true);
    return {passed:true,mode:'shared',presets:Object.keys(env.presets)};
  }
  checkEnvironment(env,names(data),true);
  const atlas=resolve(dir,env.atlas.split('?')[0]);
  assert(relative(dir,atlas).split(/[\\/]/)[0]!=='..','Local atlas required');
  const meta=await (await import('sharp')).default(atlas).metadata();
  assert(meta.format==='png'&&meta.width===meta.height&&meta.width<=data.limits.maxTextureSize,'Invalid atlas');
  return {passed:true,nodes:names(data).length,size:meta.width,presets:Object.keys(env.presets)};
}
