import { NodeIO } from "@gltf-transform/core";
import { ALL_EXTENSIONS } from "@gltf-transform/extensions";
import { writeFileSync, readFileSync } from "node:fs";
import { assert } from "./request.js";

export function warp(times, ease, bias) {
  const tau = 2 * Math.PI, duration = times.at(-1);
  assert(times.length > 1 && duration > 0 && times[0] === 0, "Expected a full zero-based clip");
  assert(Math.hypot(ease,bias) <= .85, "Invalid warp");
  const result = Float32Array.from(times, (s,i) => {
    if (!i || i === times.length-1) return s;
    const u = tau*s/duration;
    return s + duration*(ease*Math.sin(u)+bias*(1-Math.cos(u)))/tau;
  });
  assert(result.every((s,i) => Number.isFinite(s) && (!i || s > result[i-1])), "Invalid key order");
  return result;
}

// Run before compression. Never edit a shared clock in place.
export async function syncMotion(report, input, out) {
  const io = new NodeIO().registerExtensions(ALL_EXTENSIONS);
  const bytes = readFileSync(input);
  assert(bytes.toString("ascii",0,4)==="glTF", "Expected a binary GLB");
  const json = JSON.parse(bytes.toString("utf8",20,20+bytes.readUInt32LE(12)));
  assert(json.buffers?.length===1 && !json.buffers[0].uri &&
    (json.images??[]).every(i=>!i.uri) &&
    (json.extensionsUsed??[]).every(id=>ALL_EXTENSIONS.some(ext=>ext.EXTENSION_NAME===id)
      && !["EXT_meshopt_compression","KHR_draco_mesh_compression"].includes(id)),
    "Use a self-contained uncompressed GLB with supported extensions");
  const doc = await io.readBinary(bytes);
  assert(report.animation?.length && report.fps > 0, "Missing motion report");
  const changed = [], clocks = new Set();
  for (const {track,frames} of report.animation) {
    const clips = doc.getRoot().listAnimations().filter(a=>a.getName()===track.clip);
    assert(clips.length===1 && track.node, "Specify a unique clip and target node per track");
    const channels = clips[0].listChannels().filter(c=>c.getTargetNode()?.getName()===track.node);
    assert(channels.length && new Set(channels.map(c=>c.getTargetNode())).size===1, "Missing or ambiguous node");
    for (const channel of channels) {
      const sampler = channel.getSampler();
      assert(sampler.getInterpolation()==="LINEAR" && sampler.listParents().filter(p=>p.propertyType==="AnimationChannel").length===1, "Use independent linear samplers");
      assert(!clocks.has(sampler), "Overlapping tracks");
      clocks.add(sampler);
      const old = sampler.getInput(), times = old.getArray();
      assert(Math.abs(times.at(-1)-(frames[1]-frames[0])/report.fps)<.0001, "Clip length mismatch");
      sampler.setInput(old.clone().setArray(warp(times,track.ease??0,track.bias??0)));
      if (!old.listParents().some(p=>p.propertyType!=="Root")) old.dispose();
      changed.push([track.clip,track.node,channel.getTargetPath()]);
    }
  }
  writeFileSync(out,await io.writeBinary(doc),{flag:"wx"});
  return {changed};
}
