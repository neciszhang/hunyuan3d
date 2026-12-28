import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Document, NodeIO } from "@gltf-transform/core";
import { compareGeometry } from "../src/geometry-compare.js";
async function fixture() {
  const dir = mkdtempSync(join(tmpdir(), "hunyuan-compare-"));
  const doc = new Document(),
    b = doc.createBuffer();
  const attr = (type, data) =>
    doc.createAccessor().setBuffer(b).setType(type).setArray(data);
  const p = doc
    .createPrimitive()
    .setAttribute(
      "POSITION",
      attr("VEC3", new Float32Array([0, 0, 0, 1, 0, 0, 0, 1, 0])),
    )
    .setAttribute(
      "TEXCOORD_0",
      attr("VEC2", new Float32Array([0, 0, 1, 0, 0, 1])),
    )
    .setIndices(attr("SCALAR", new Uint16Array([0, 1, 2])))
    .setMaterial(doc.createMaterial("material"));
  const mesh = doc.createMesh("mesh").addPrimitive(p);
  const node = doc.createNode("object").setMesh(mesh),
    copy = doc.createNode("instance").setMesh(mesh);
  const scene = doc.createScene("scene").addChild(node).addChild(copy);
  doc.getRoot().setDefaultScene(scene);
  const io = new NodeIO(),
    before = join(dir, "a.glb"),
    after = join(dir, "b.glb");
  await io.write(before, doc);
  return { doc, io, before, after, node, p };
}
test("comparison ignores material changes and counts placed instances", async () => {
  const f = await fixture();
  f.p.getMaterial().setBaseColorFactor([1, 0, 0, 1]);
  await f.io.write(f.after, f.doc);
  const r = await compareGeometry(f.before, f.after);
  assert.equal(r.equal, true);
  assert.equal(r.beforeTriangles, 2);
});
test("comparison finds UV and transform changes even with equal triangle counts", async () => {
  const f = await fixture();
  f.p.getAttribute("TEXCOORD_0").getArray()[0] = 0.5;
  f.node.setTranslation([1, 0, 0]);
  await f.io.write(f.after, f.doc);
  const r = await compareGeometry(f.before, f.after);
  assert.equal(r.equal, false);
  assert.equal(r.beforeTriangles, r.afterTriangles);
  assert.ok(r.changes.some((x) => x.kind === "transform-or-parent"));
  assert.ok(r.changes.some((x) => x.kind === "topology-or-attributes"));
});
test("comparison rejects duplicate node names rather than dropping a mesh", async () => {
  const f = await fixture();
  f.doc.getRoot().listNodes()[1].setName("object");
  await f.io.write(f.after, f.doc);
  await assert.rejects(() => compareGeometry(f.before, f.after), /unique/);
});

test("comparison distinguishes normalized integer widths", async () => {
  const f = await fixture();
  const color = f.doc
    .createAccessor()
    .setBuffer(f.doc.getRoot().listBuffers()[0])
    .setType("VEC3")
    .setNormalized(true)
    .setArray(new Uint8Array([255, 0, 0, 255, 0, 0, 255, 0, 0]));
  f.p.setAttribute("COLOR_0", color);
  await f.io.write(f.before, f.doc);
  color.setArray(new Uint16Array([255, 0, 0, 255, 0, 0, 255, 0, 0]));
  await f.io.write(f.after, f.doc);
  assert.equal((await compareGeometry(f.before, f.after)).equal, false);
});
