import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Document, NodeIO } from "@gltf-transform/core";
import { warp, syncMotion } from "../src/motion.js";

test("time warp preserves endpoints and strictly increasing samples", () => {
  const times = Array.from({length: 235}, (_,i) => i / 30);
  const out = warp(times, -.38, .35);
  assert.equal(out[0], 0);
  assert.equal(out.at(-1), Math.fround(7.8));
  assert.ok(out[117] > times[117]);
  assert.ok(out.every((v,i) => !i || v > out[i-1]));
  assert.throws(() => warp(times, .8, .8));
  assert.throws(() => warp([0, 1, 1], .5, .1));
});

test("motion sync isolates shared clocks and rejects duration drift or overwrite", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "idle-"));
  t.after(() => rmSync(dir,{recursive:true,force:true}));
  const input = join(dir,"source.glb"), out = join(dir,"output.glb");
  const doc = new Document(), io = new NodeIO(), buf = doc.createBuffer();
  const acc = (type,data) => doc.createAccessor().setType(type).setArray(new Float32Array(data)).setBuffer(buf);
  const clock = acc("SCALAR",[0,.5,1]), pos = acc("VEC3",[0,0,0,1,0,0,0,0,0]);
  const clip = doc.createAnimation("Idle"), scene = doc.createScene();
  for (const id of ["hand","disc"]) {
    const node = doc.createNode(id);
    scene.addChild(node);
    const sampler = doc.createAnimationSampler().setInput(clock).setOutput(pos);
    clip.addSampler(sampler).addChannel(doc.createAnimationChannel().setTargetNode(node).setTargetPath("translation").setSampler(sampler));
  }
  await io.write(input,doc);
  const report = {fps:30,animation:[{frames:[1,31],track:{clip:"Idle",node:"hand",bias:.5}}]};
  await assert.rejects(syncMotion({...report,fps:25},input,out),/length mismatch/);
  await syncMotion(report,input,out);
  const [a,b] = (await io.read(out)).getRoot().listAnimations()[0].listSamplers();
  assert.ok(a.getInput().getArray()[1]>.5);
  assert.equal(b.getInput().getArray()[1],.5);
  assert.deepEqual(a.getOutput().getArray(),b.getOutput().getArray());
  await assert.rejects(syncMotion(report,input,out),/EEXIST/);
});
