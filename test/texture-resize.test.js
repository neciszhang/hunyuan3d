import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Document, NodeIO } from "@gltf-transform/core";
import sharp from "sharp";
import { resizeTextures } from "../src/texture-resize.js";

test("texture resize selects material slots even when texture names are misleading", async () => {
  const dir = mkdtempSync(join(tmpdir(), "hunyuan-textures-"));
  const input = join(dir, "source.glb"),
    output = join(dir, "resized.glb");
  const document = new Document(),
    buffer = document.createBuffer();
  const image = async (color) =>
    sharp({
      create: { width: 1024, height: 1024, channels: 4, background: color },
    })
      .png()
      .toBuffer();
  const base = document
    .createTexture("looks_like_normal")
    .setMimeType("image/png")
    .setImage(await image("#43bcb0"));
  const normal = document
    .createTexture("looks_like_base_color")
    .setMimeType("image/png")
    .setImage(await image("#8080ff"));
  const mr = document
    .createTexture("generic_texture")
    .setMimeType("image/png")
    .setImage(await image("#00b400"));
  const material = document
    .createMaterial("PBR")
    .setBaseColorTexture(base)
    .setNormalTexture(normal)
    .setMetallicRoughnessTexture(mr);
  const positions = document
    .createAccessor("POSITION")
    .setType("VEC3")
    .setBuffer(buffer)
    .setArray(new Float32Array([0, 0, 0, 1, 0, 0, 0, 1, 0]));
  const normals = document
    .createAccessor("NORMAL")
    .setType("VEC3")
    .setBuffer(buffer)
    .setArray(new Float32Array([0, 0, 1, 0, 0, 1, 0, 0, 1]));
  const uvs = document
    .createAccessor("TEXCOORD_0")
    .setType("VEC2")
    .setBuffer(buffer)
    .setArray(new Float32Array([0, 0, 1, 0, 0, 1]));
  const indices = document
    .createAccessor("indices")
    .setType("SCALAR")
    .setBuffer(buffer)
    .setArray(new Uint16Array([0, 1, 2]));
  const primitive = document
    .createPrimitive()
    .setAttribute("POSITION", positions)
    .setAttribute("NORMAL", normals)
    .setAttribute("TEXCOORD_0", uvs)
    .setIndices(indices)
    .setMaterial(material);
  document
    .createScene("scene")
    .addChild(
      document
        .createNode("node")
        .setMesh(document.createMesh("mesh").addPrimitive(primitive)),
    );
  const io = new NodeIO();
  await io.write(input, document);

  const result = await resizeTextures({
    input,
    out: output,
    sizes: { baseColor: 512, normal: 256, metallicRoughness: 128 },
  });
  assert.equal(result.changes.length, 3);
  const resized = await io.read(output);
  const textures = resized.getRoot().listTextures();
  const dimensions = Object.fromEntries(
    await Promise.all(
      textures.map(async (texture) => [
        texture.getName(),
        (await sharp(texture.getImage()).metadata()).width,
      ]),
    ),
  );
  assert.deepEqual(dimensions, {
    looks_like_normal: 512,
    looks_like_base_color: 256,
    generic_texture: 128,
  });
  assert.equal(
    resized
      .getRoot()
      .listMeshes()[0]
      .listPrimitives()[0]
      .getIndices()
      .getCount(),
    3,
  );
});

test("JPG and named limits preserve transparent pixels and Meshopt packets", async (t) => {
  const { readFileSync, rmSync } = await import("node:fs");
  const { ALL_EXTENSIONS, EXTMeshoptCompression } = await import("@gltf-transform/extensions");
  const { MeshoptEncoder } = await import("meshoptimizer");
  await MeshoptEncoder.ready;
  const dir = mkdtempSync(join(tmpdir(), "compressed-textures-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const doc = new Document(), buffer = doc.createBuffer(), io = new NodeIO();
  const pos = doc.createAccessor().setType("VEC3").setBuffer(buffer)
    .setArray(new Float32Array([0,0,0,1,0,0,0,1,0]));
  const uv = doc.createAccessor().setType("VEC2").setBuffer(buffer)
    .setArray(new Float32Array([0,0,1,0,0,1]));
  const scene = doc.createScene();
  for (const [name, alpha] of [["printed", 1], ["glass", 0.5]]) {
    const rgba = await sharp({create:{width:512,height:256,channels:4,
      background:{r:100,g:83,b:12,alpha}}}).png().toBuffer();
    const texture = doc.createTexture(name).setMimeType("image/png").setImage(rgba);
    const mat = doc.createMaterial(name).setBaseColorTexture(texture)
      .setAlphaMode(alpha === 1 ? "OPAQUE" : "BLEND");
    const prim = doc.createPrimitive().setMaterial(mat).setAttribute("POSITION",pos)
      .setAttribute("TEXCOORD_0",uv);
    scene.addChild(doc.createNode(name).setMesh(doc.createMesh().addPrimitive(prim)));
  }
  const input = join(dir,"source.glb"), out = join(dir,"out.glb");
  doc.createExtension(EXTMeshoptCompression).setRequired(true);
  io.registerExtensions(ALL_EXTENSIONS).registerDependencies({"meshopt.encoder":MeshoptEncoder});
  await io.write(input, doc);
  const options = {input,out,sizes:{baseColor:128},opaqueJpeg:true,jpegQuality:87};
  await assert.rejects(resizeTextures({...options,jpegQuality:101}), /jpeg quality/);
  await assert.rejects(resizeTextures({...options,limits:{missing:256}}), /unknown or unselected/);
  const result = await resizeTextures({...options,limits:{printed:256}});
  const byName = Object.fromEntries(result.changes.map(c=>[c.texture,c]));
  assert.equal(byName.printed.format, "jpeg");
  assert.deepEqual(byName.printed.after, [256,128]);
  assert.deepEqual(byName.glass.after, [128,64]);
  const packets = async file => {
    const {json,resources} = await io.binaryToJSON(readFileSync(file));
    const bytes = resources["@glb.bin"];
    const get = v => bytes.subarray(v.byteOffset ?? 0,(v.byteOffset ?? 0)+v.byteLength);
    const glass = json.images.find(i=>i.name==="glass");
    assert.equal(glass.mimeType, "image/png");
    assert.equal((await sharp(get(json.bufferViews[glass.bufferView])).stats()).isOpaque,false);
    return json.bufferViews.map(v=>v.extensions?.EXT_meshopt_compression).filter(Boolean).map(get);
  };
  const original = await packets(input);
  assert.ok(original.length);
  assert.deepEqual(await packets(out),original);
});

test("single PNG mode keeps RGBA and unrelated textures intact", async t => {
  const { rmSync } = await import("node:fs");
  const dir = mkdtempSync(join(tmpdir(), "lossless-png-"));
  t.after(() => rmSync(dir, {recursive:true,force:true}));
  const input = join(dir, "source.glb"), out = join(dir, "out.glb");
  const io = new NodeIO(), doc = new Document();
  doc.createBuffer();
  const rgba = Buffer.alloc(128*128*4);
  for (let i=0; i<rgba.length; i++) rgba[i]=(i + (i>>9)) % 256;
  const png = await sharp(rgba,{raw:{width:128,height:128,channels:4}})
    .png({compressionLevel:0}).toBuffer();
  for (const name of ["glass","other"]) doc.createTexture(name).setMimeType("image/png").setImage(png);
  await io.write(input, doc);
  await assert.rejects(resizeTextures({input,out,losslessPng:"missing"}),/one named/);
  await assert.rejects(resizeTextures({input,out,losslessPng:"glass",sizes:{baseColor:128}}),/alone/);
  const result = await resizeTextures({input,out,losslessPng:"glass"});
  assert.ok(result.outputBytes<result.inputBytes);
  const [glass,other]=(await io.read(out)).getRoot().listTextures();
  assert.ok(png.equals(other.getImage()));
  assert.ok(rgba.equals(await sharp(glass.getImage()).raw().toBuffer()));
});
