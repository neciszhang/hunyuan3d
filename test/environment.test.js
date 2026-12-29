import test from 'node:test';
import assert from 'node:assert/strict';
import {checkEnvironment,presets} from '../src/environment.js';
test('shared weather requires no mesh or atlas',()=>{
 const config={default:'afternoon',transitionDuration:3,presets};
 checkEnvironment(config,[],true);
 assert.throws(()=>checkEnvironment({...config,transitionDuration:0},[],true));
 assert.throws(()=>checkEnvironment({...config,presets:{...presets,rain:{}}},[],true));
});
test('optional lamp atlas rejects a missing receiver',()=>{
 const config={default:'afternoon',schemaVersion:1,transitionDuration:3,presets,atlas:'light.png',lamps:['a','b'],tiles:{a:[0,0,.4]}};
 assert.throws(()=>checkEnvironment(config,['a','b'],true));
 config.tiles.b=[.5,.5,.4];
 checkEnvironment(config,['a','b'],true);
});
test('sky controls are optional for legacy jobs and bounded in new jobs',()=>{
 const {afternoon,sunset,night,rain}=presets;
 const config={default:'afternoon',transitionDuration:3,presets:{afternoon,sunset,night,rain}};
 checkEnvironment(config,[],true);
 for(const field of ['cloud','disc','moon','stars','snow','veil']){
   assert.throws(()=>checkEnvironment({...config,presets:{...presets,aurora:{...presets.aurora,[field]:1.1}}},[],true));
 }
});
