import { sessionStamp } from "./credits.js";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { dirname, resolve } from "node:path";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import sharp from "sharp";
import { atomicJSON, readJSON, downloadURL } from "./io.js";
import { assert } from "./request.js";

const models = ["hy-3d-3.6-flash", "hy-3d-3.6"];
const schema = "tokenhub-3d.v1";
const hash = b => createHash("sha256").update(b).digest("hex");
function key() {
  if (process.env.TOKENHUB_API_KEY) return process.env.TOKENHUB_API_KEY.trim();
  if (process.platform !== "darwin") return "";
  const r = spawnSync("/usr/bin/security", ["find-generic-password", "-s", "hunyuan3d-tokenhub", "-w"], {encoding:"utf8"});
  return r.status === 0 ? r.stdout.trim() : "";
}
export const hubConfigured = () => Boolean(key());

export async function prepareHub(path, localReview=false) {
  const request = typeof path === "string" ? readJSON(path) : path;
  const {model, views, faceCount, pbr} = request;
  const optional=["seam_less","tex_res","tex_fmt","bake_lighting","ao_strength"];
  assert(Object.keys(request).every(k=>["model","views","faceCount","pbr","title",...optional].includes(k)), "unknown request field");
  assert(models.includes(model), "explicit 3.6 or 3.6-flash model required");
  assert(Number.isInteger(faceCount) && faceCount>=1000 && faceCount<=2000000, "invalid faceCount");
  assert(typeof pbr==="boolean" && typeof views?.front==="string", "expected pbr boolean and views.front");
  const images = [], refs = {};
  const multi = Object.keys(views).length > 1;
  if(localReview) assert(multi, "local multiview review requires at least two images");
  const body={model,face_count:faceCount,generate_type:"Normal",enable_pbr:pbr,bake_lighting:false};
  for(const k of optional) if(Object.hasOwn(request,k)){
    const v=request[k];
    if(k==="tex_res") assert(["2k","4k"].includes(v)||(model===models[1] && v==="8k"),"invalid tex_res");
    else if(k==="tex_fmt") assert(["png","jpeg","jpg","webp"].includes(v),"invalid tex_fmt");
    else if(k==="ao_strength") assert(multi && Number.isFinite(v) && v>=0 && v<=1,"ao_strength requires multiple views and a number from 0 to 1");
    else assert(typeof v==="boolean","invalid "+k);
    body[k]=v;
  }
  for (const [name, file] of Object.entries(views)) {
    assert(["front","back","left","right","top","bottom","leftFront","rightFront"].includes(name), "invalid view");
    assert(typeof file==="string" && file.length>0,"missing view source");
    if(localReview) assert(!file.includes("://"),"local review expects local image paths");
    if (!localReview && (multi || file.startsWith("https://"))) {
      assert(URL.canParse(file) && new URL(file).protocol==="https:" && !new URL(file).username && !new URL(file).password,
        "Multi-view requires provider-readable HTTPS image URLs. For local Base64 use front only.");
      refs[name]={urlSha256:hash(file)};
      if (!multi || (model===models[1] && name==="front")) body.image_url=file;
      else images.push({view_type:name.replace("Front","_front"),view_image_url:file});
      continue;
    }
    const bytes=readFileSync(resolve(dirname(path),file));
    if(localReview) assert(bytes.length<10000000,"review image exceeds URL size limit");
    else assert(bytes.length<=6*1024*1024, "local image exceeds 6 MiB limit");
    const {width,height,format,pages}=await sharp(bytes).metadata();
    assert(["png","jpeg","webp"].includes(format) && (pages??1)===1 && Math.min(width,height)>=128 && Math.max(width,height)<=5000,"invalid image format or dimensions");
    refs[name]={width,height,sha256:hash(bytes)};
    if(!localReview) body.image_base64=bytes.toString("base64");
  }
  if(localReview) return {meta:{model,refs,faceCount,pbr,submittable:false,requires:"HTTPS URLs"}};
  if (multi) body.multi_view_images=images;
  return {body, meta:{model,refs,faceCount,pbr,requestSha256:hash(JSON.stringify(body))}};
}

function client() {
  const token=key();
  assert(token,"TOKENHUB_API_KEY or macOS hunyuan3d-tokenhub required");
  return async (op,body)=>{
    const res=await fetch("https://tokenhub.tencentmaas.com/v1/api/3d/"+op,{
      method:"POST",redirect:"error",signal:AbortSignal.timeout(60000),
      headers:{"Content-Type":"application/json",Authorization:"Bearer "+token},
      body:JSON.stringify(body)
    });
    const data=await res.json();
    if(!res.ok && !data.error) throw new Error("TokenHub HTTP "+res.status);
    return data;
  };
}

export async function hubMain(args,api,download=downloadURL) {
  const [command,input,flag,file,option]=args;
  if(command==="validate-local" && args.length===2) return (await prepareHub(input,true)).meta;
  if(command==="validate" && args.length===2) return (await prepareHub(input)).meta;
  if(command==="probe" && args.length===1){
    api??=client();
    const results=[];
    for(const model of models){
      const q=await api("query",{model,id:"0"});
      const code=q.error?.code;
      assert(["FailedOperation.JobNotExist","FailedOperation.JobNotFound"].includes(code),"unexpected query response: "+code);
      results.push({model,code,requestId:q.request_id});
    }
    return results;
  }
  if(command==="submit"){
    assert(args.length===5 && flag==="--state" && option==="--confirm-spend","expected request --state file --confirm-spend");
    const {body,meta}=await prepareHub(input);
    api??=client();
    const state={schema,...meta,...sessionStamp(),createdAt:new Date().toISOString(),status:"unknown_submission"};
    mkdirSync(dirname(file),{recursive:true});
    writeFileSync(file,JSON.stringify(state),{flag:"wx",mode:0o600});
    const result=await api("submit",body);
    state.requestId=result.request_id;
    if(result.error || typeof result.id!=="string" || !result.id){
      state.code=result.error?.code;
      if(!result.id && String(state.code)==="401008") state.status="rejected";
      if(state.code && state.requestId && !result.id && /^(InvalidParameter|AuthFailure)/.test(state.code)) state.status="rejected";
      atomicJSON(file,state);
      throw new Error(state.status+" "+(state.code??"missing job id")+" (see state)");
    }
    state.id=result.id;
    state.status=result.status??"submitted";
    atomicJSON(file,state);
    return state;
  }
  const downloading=command==="download";
  assert(input==="--state" && ((command==="status" && args.length===3) || (downloading && args.length===5 && file==="--out" && option.endsWith(".glb"))),"invalid hub command or arguments");
  const state=readJSON(flag);
  assert(state.schema===schema && models.includes(state.model) && state.id,"missing confirmed TokenHub job");
  const result=await (api??client())("query",{model:state.model,id:state.id});
  const failedJob = result.object === "3d_job" && result.status === "failed" &&
    result.created_at && !["FailedOperation.JobNotExist","FailedOperation.JobNotFound"].includes(result.error?.code);
  assert((!result.error || failedJob) && result.status && (!result.id || result.id===state.id),"query failed: "+result.error?.code);
  state.code = result.error?.code;
  state.status=result.status;
  state.queryRequestId=result.request_id;
  state.credits=result.result_credit_consumed;
  atomicJSON(flag,state);
  if(downloading){
    const url=result.data?.find(item=>item.type?.toLowerCase()==="glb")?.url;
    assert(result.status==="completed" && url,"no completed GLB");
    assert(!existsSync(option),"output exists");
    mkdirSync(dirname(option),{recursive:true});
    state.glbSha256=await download(url,option);
    atomicJSON(flag,state);
  }
  return state;
}
