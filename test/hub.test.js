import test from "node:test";
import assert from "node:assert/strict";
import {mkdtempSync,writeFileSync,readFileSync} from "node:fs";
import {join} from "node:path";
import {tmpdir} from "node:os";
import sharp from "sharp";
import {prepareHub,hubMain} from "../src/hub.js";

const dir=mkdtempSync(join(tmpdir(),"hy36-"));
await sharp({create:{width:128,height:128,channels:3,background:"red"}}).png().toFile(join(dir,"a.png"));
const path=join(dir,"request.json");
const front="a.png", back=front;
function fixture(model,views,props={}){
  writeFileSync(path,JSON.stringify({model,views,faceCount:5000,pbr:true,...props}));
  return path;
}
const standard="hy-3d-3.6", flash=standard+"-flash";
test("local review retains both hashes without producing a submission",async()=>{
  const request=fixture(flash,{front,back});
  const result=await hubMain(["validate-local",request]);
  assert.equal(result.submittable,false);
  assert.deepEqual(Object.keys(result.refs),["front","back"]);
  await assert.rejects(prepareHub(request),/HTTPS/);
  await assert.rejects(hubMain(["validate-local",fixture(flash,{front})]),/two images/);
});
test("3.6 multiview with baked lighting and AO preserves the complete payload",async()=>{
  const views={front:"https://example.org/f",back:"https://example.org/b",leftFront:"https://example.org/l"};
  const options={tex_res:"4k",tex_fmt:"jpeg",bake_lighting:true,ao_strength:0.35,seam_less:false};
  const input={model:standard,faceCount:50000,views,pbr:true,...options};
  const {body,meta}=await prepareHub(input);
  assert.deepEqual(body,{model:standard,face_count:50000,enable_pbr:true,generate_type:"Normal",
    image_url:views.front,multi_view_images:[{view_type:"back",view_image_url:views.back},
    {view_type:"left_front",view_image_url:views.leftFront}],...options});
  assert.doesNotMatch(JSON.stringify(meta),/example.org/);
  for(const patch of [{views:{front:views.front}},{ao_strength:-1},{ao_strength:1.1},{tex_res:"16k"},{bake_lighting:"true"}])
    await assert.rejects(prepareHub({...input,...patch}));
});
test("Flash seam preference preserves all views with 4k JPEG",async()=>{
  const views={front:"https://example.org/f",back:"https://example.org/b",leftFront:"https://example.org/l"};
  const input={model:flash,views,faceCount:200000,pbr:true,tex_res:"4k",tex_fmt:"jpeg",bake_lighting:false,ao_strength:0,seam_less:true};
  const {body}=await prepareHub(input);
  assert.deepEqual(body.multi_view_images.map(i=>i.view_type),["front","back","left_front"]);
  assert.equal(body.image_url,undefined);
  assert.equal(body.seam_less,true);
  assert.equal(body.ao_strength,0);
  await assert.rejects(prepareHub({...input,tex_res:"8k"}),/invalid tex_res/);
});
test("two formats, single image and input guardrails",async()=>{
  for(const model of [standard,flash]){
    assert.ok((await prepareHub(fixture(model,{front}))).body.image_base64);
    await assert.rejects(prepareHub(fixture(model,{front,back})),/HTTPS/);
    const urls={front:"https://example.org/front.png",back:"https://example.org/back.png"};
    const {body,meta}=await prepareHub(fixture(model,urls));
    assert.equal(body.image_url,model===standard?urls.front:undefined);
    assert.equal(body.image_base64,undefined);
    assert.doesNotMatch(JSON.stringify(meta),/example.org/);
    for(const item of body.multi_view_images) assert.deepEqual(item,{view_type:item.view_type,view_image_url:urls[item.view_type]});
    assert.deepEqual(body.multi_view_images.map(x=>x.view_type),model===standard?["back"]:["front","back"]);
  }
  await assert.rejects(prepareHub(fixture("3.1",{front})));
  await assert.rejects(prepareHub(fixture(flash,{back})));
  await assert.rejects(prepareHub(fixture(flash,{front},{faceCount:4})));
});
test("quota rejection without job ID stops the batch without a duplicate submission",async()=>{
  const state=join(dir,"quota.json");
  const args=["submit",fixture(standard,{front}),"--state",state,"--confirm-spend"];
  let calls=0;
  const api=async()=>{calls++;return {error:{code:"401008"}}};
  await assert.rejects(hubMain(args,api),/rejected 401008/);
  assert.equal(JSON.parse(readFileSync(state)).status,"rejected");
  await assert.rejects(hubMain(args,api),/EEXIST/);
  assert.equal(calls,1);
});
test("only explicit spend, unknown submissions stay reserved",async()=>{
  const state=join(dir,"unknown.json");
  const args=["submit",fixture(flash,{front}),"--state",state,"--confirm-spend"];
  let n=0;
  const offline=async()=>{n++;throw new Error("timeout")};
  await assert.rejects(hubMain(args.slice(0,-1),offline),/confirm-spend/);
  await assert.rejects(hubMain(args,offline),/timeout/);
  await assert.rejects(hubMain(args,offline),/EEXIST/);
  assert.equal(n,1);
  assert.equal(JSON.parse(readFileSync(state)).status,"unknown_submission");
});
test("mock submission, status and GLB retrieval without storing temporary URLs",async()=>{
  for(const model of [standard,flash]){
    const state=join(dir,model+".json");
    const api=async(op,data)=>{
      assert.equal(data.model,model);
      if(op==="submit")return {id:"123",status:"queued"};
      assert.equal(data.id,"123");
      return {status:"completed",result_credit_consumed:17,data:[{type:"GLB",url:"https://example.org/private"}]};
    };
    await hubMain(["submit",fixture(model,{front}),"--state",state,"--confirm-spend"],api);
    assert.equal((await hubMain(["status","--state",state],api)).credits,17);
    const r=await hubMain(["download","--state",state,"--out",join(dir,"a.glb")],api,async()=>"digest");
    assert.equal(r.glbSha256,"digest");
    assert.doesNotMatch(readFileSync(state,"utf8"),/private|base64/);
  }
});
test("failed 3d_job is terminal even when the response contains an error",async()=>{
  const state=join(dir,"failed.json");
  await hubMain(["submit",fixture(flash,{front}),"--state",state,"--confirm-spend"],async()=>({id:"789",status:"queued"}));
  const args=["status","--state",state];
  await assert.rejects(hubMain(args,async()=>({error:{code:"401002"}})),/query failed/);
  const result=await hubMain(args,async()=>({object:"3d_job",created_at:123,status:"failed",error:{code:"FailedOperation.InnerError"}}));
  assert.equal(result.status,"failed");
  assert.equal(JSON.parse(readFileSync(state)).code,"FailedOperation.InnerError");
  assert.equal(result.credits,undefined);
});
test("probe can only query id 0 and rejects auth errors",async()=>{
  assert.equal((await hubMain(["probe"],async(op,d)=>{
    assert.equal(op,"query");assert.equal(d.id,"0");
    return {error:{code:"FailedOperation.JobNotExist"}};
  })).length,2);
  await assert.rejects(hubMain(["probe"],async()=>({error:{code:"401002"}})));
});

test("eight views keep the correct front slot for each TokenHub model", async () => {
  const names = ["front", "left", "right", "back", "top", "bottom", "leftFront", "rightFront"];
  const views = Object.fromEntries(names.map(name => [name, "https://example.org/" + name + ".png"]));
  for (const model of [standard, flash]) {
    const {body} = await prepareHub({model, views, faceCount: 2000000, pbr: true});
    assert.equal(body.image_url, model === standard ? views.front : undefined);
    assert.deepEqual(body.multi_view_images, names.slice(model === standard ? 1 : 0).map(name => ({
      view_type: name.replace("Front", "_front"), view_image_url: views[name],
    })));
  }
});
