import { readFileSync, writeFileSync } from "node:fs";
import { NodeIO } from "@gltf-transform/core";
import { ALL_EXTENSIONS } from "@gltf-transform/extensions";
import { listTextureSlots } from "@gltf-transform/functions";
import { MeshoptDecoder } from "meshoptimizer";
import sharp from "sharp";
import { assert } from "./request.js";
import { digest } from "./provenance.js";
import { repackTextures } from "./repack-textures.js";
import { analyze } from "./scene.js";

const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
export async function decode(file) {
  await MeshoptDecoder.ready;
  const io = new NodeIO()
    .registerExtensions(ALL_EXTENSIONS)
    .registerDependencies({ "meshopt.decoder": MeshoptDecoder });
  const bytes = readFileSync(file),
    doc = await io.readBinary(bytes);
  return { io, bytes, root: doc.getRoot() };
}
const pixels = (data) => sharp(data).ensureAlpha().raw().toBuffer();
export async function variant(file, to, tier, policy = {}) {
  const { io, bytes, root } = await decode(file);
  const textures = root.listTextures(),
    changes = [],
    limits = policy.limits ?? {};
  const preserve = new Set();
  for (const id of policy.protectAssets ?? []) {
    const branch = root.listNodes().find((n) => n.getName() === id);
    assert(branch, "Unknown protected asset " + id);
    branch.traverse((n) => {
      for (const p of n.getMesh()?.listPrimitives() ?? [])
        preserve.add(p.getMaterial()?.getBaseColorTexture());
    });
  }
  const quality = policy.quality ?? 87;
  assert(
    Number.isInteger(quality) && quality > 0 && quality <= 100,
    "Invalid JPEG quality",
  );
  for (const key of Object.keys(limits))
    assert(
      textures.filter((t) => t.getName() === key).length === 1,
      "Unknown or ambiguous texture " + key,
    );
  for (const tex of textures) {
    const name = tex.getName(),
      data = tex.getImage(),
      slots = listTextureSlots(tex),
      mime = tex.getMimeType();
    const row = {
      name,
      slots,
      before: data.length,
      after: data.length,
      format: mime,
      size: tex.getSize(),
      mode: "keep",
    };
    changes.push(row);
    if (preserve.has(tex)) {
      row.mode = "protected";
      continue;
    }
    if (tier === "original" || !["image/png", "image/jpeg"].includes(mime))
      continue;
    const image = sharp(data),
      meta = await image.metadata();
    const base = slots.length === 1 && slots[0] === "baseColorTexture";
    const alpha = meta.hasAlpha && !(await image.stats()).isOpaque;
    let packed;
    if (alpha || !base) {
      if (
        mime !== "image/png" ||
        meta.depth !== "uchar" ||
        (meta.pages ?? 1) !== 1
      )
        continue;
      packed = await image
        .png({ compressionLevel: 9, adaptiveFiltering: true })
        .toBuffer();
      assert(
        (await pixels(data)).equals(await pixels(packed)),
        "PNG RGBA mismatch: " + name,
      );
      row.identicalRGBA = true;
      row.mode = "lossless";
    } else {
      const cap =
        tier === "compact"
          ? (policy.compact ?? 512)
          : (limits[name] ?? policy.size ?? 512);
      assert(
        Number.isInteger(cap) && cap > 0 && cap <= 1024,
        "Invalid texture size",
      );
      const shrink = Math.max(meta.width, meta.height) > cap;
      if (!shrink && mime === "image/jpeg" && !policy.reencode) continue;
      if (shrink)
        image.resize(cap, cap, { fit: "inside", withoutEnlargement: true });
      packed = await image
        .removeAlpha()
        .jpeg({ quality, chromaSubsampling: "4:4:4" })
        .toBuffer();
      row.mode = "jpeg";
    }
    if (packed.length >= data.length) {
      row.mode = "keep";
      continue;
    }
    tex
      .setImage(packed)
      .setMimeType(row.mode === "jpeg" ? "image/jpeg" : "image/png");
    Object.assign(row, {
      after: packed.length,
      format: tex.getMimeType(),
      size: tex.getSize(),
    });
  }
  const output = changes.some((x) => x.before > x.after)
    ? repackTextures(await io.binaryToJSON(bytes), textures)
    : bytes;
  writeFileSync(to, output, { flag: "wx" });
  return changes;
}

// Bind a revision to decoded data. Compression and buffer offsets are not identity.
export async function snapshot(file, manifest) {
  const report = await analyze(file),
    { root } = await decode(file);
  const h = (x) => digest(JSON.stringify(x));
  const imageOf = (m) => m?.getBaseColorTexture()?.getImage();
  const assets = {};
  for (const asset of manifest.assets) {
    const nodes = new Set(asset.parts.map((p) => p.node));
    const parts = report.parts.filter((p) => nodes.has(p.name));
    const materials = parts.map((p) =>
      root
        .listNodes()
        .find((n) => n.getName() === p.name)
        .getMesh()
        .listPrimitives()[0]
        .getMaterial(),
    );
    const branch = root.listNodes().find((n) => n.getName() === asset.node),
      bindings = [];
    branch.traverse((n) => {
      const skin = n.getSkin();
      bindings.push([
        n.getName(),
        n.listChildren().map((x) => x.getName()),
        n.getMatrix(),
        n.getWeights(),
        skin?.getInverseBindMatrices()?.getArray() &&
          digest(
            new Uint8Array(
              skin.getInverseBindMatrices().getArray().buffer,
              skin.getInverseBindMatrices().getArray().byteOffset,
              skin.getInverseBindMatrices().getArray().byteLength,
            ),
          ),
      ]);
    });
    assets[asset.id] = {
      mesh: h([parts, bindings]),
      motion: h(report.clips.filter((c) => c.name.startsWith(asset.id + "__"))),
      material: h(
        materials.map((m) => [
          m.getName(),
          m.getAlphaMode(),
          m.getAlphaCutoff(),
          m.getDoubleSided(),
          m.getBaseColorFactor(),
          m.getMetallicFactor(),
          m.getRoughnessFactor(),
          m.getEmissiveFactor(),
          m.listExtensions().map((e) => e.extensionName),
        ]),
      ),
      texture: h(
        materials.map((m) =>
          [
            imageOf(m),
            m.getNormalTexture()?.getImage(),
            m.getEmissiveTexture()?.getImage(),
            m.getMetallicRoughnessTexture()?.getImage(),
            m.getOcclusionTexture()?.getImage(),
          ].map((x) => (x ? digest(x) : null)),
        ),
      ),
      parts: h(asset.parts),
      identity: h([
        asset.id,
        asset.label,
        asset.order,
        asset.node,
        asset.motionNode,
        asset.lighting,
        asset.animations,
        asset.thumbnail,
      ]),
    };
  }
  return {
    assets,
    camera: h([manifest.camera, manifest.reviewCamera]),
    rendering: h(manifest.rendering),
  };
}
export function regressions(a, b, allowed = {}) {
  const differences = [];
  for (const key of ["camera", "rendering"])
    if (a[key] !== b[key] && !allowed.scene?.includes(key))
      differences.push(key);
  for (const id of new Set([
    ...Object.keys(a.assets),
    ...Object.keys(b.assets),
  ])) {
    if (!a.assets[id] || !b.assets[id]) {
      differences.push(id);
      continue;
    }
    for (const key of Object.keys(a.assets[id])) {
      if (
        !same(a.assets[id][key], b.assets[id][key]) &&
        !allowed[id]?.includes(key)
      )
        differences.push(id + "." + key);
    }
  }
  return differences;
}
export function rank(
  rows,
  { targetBytes = 4000000, maxError = 2, maxLocalError = 10 } = {},
) {
  assert(
    Number.isFinite(targetBytes) &&
      targetBytes > 0 &&
      Number.isFinite(maxError) &&
      maxError >= 0 &&
      Number.isFinite(maxLocalError) &&
      maxLocalError >= 0,
    "Invalid quality budget",
  );
  const eligible = rows.filter(
    (r) => r.valid && r.error <= maxError && r.worstTile <= maxLocalError,
  );
  assert(eligible.length, "No candidate satisfies quality limits");
  const fits = eligible.filter((r) => r.bytes <= targetBytes);
  // Never silently sacrifice the last approved quality to hit a byte target.
  const choice = fits[0] ?? eligible[0];
  return {
    tier: choice.tier,
    targetBytes,
    withinBudget: choice.bytes <= targetBytes,
  };
}
