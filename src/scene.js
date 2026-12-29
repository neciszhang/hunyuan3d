import { NodeIO, Logger } from "@gltf-transform/core";
import { ALL_EXTENSIONS } from "@gltf-transform/extensions";
import { compactPrimitive, prune } from "@gltf-transform/functions";
import { MeshoptDecoder, MeshoptSimplifier as M } from "meshoptimizer";
import draco from "draco3dgltf";
import { readFileSync, writeFileSync, statSync } from "node:fs";
import { digest } from "./provenance.js";
import { assert } from "./request.js";
import sharp from "sharp";
async function open(file) {
  await Promise.all([MeshoptDecoder.ready, M.ready]);
  const io = new NodeIO()
    .registerExtensions(ALL_EXTENSIONS)
    .registerDependencies({
      "meshopt.decoder": MeshoptDecoder,
      "draco3d.decoder": await draco.createDecoderModule(),
    });
  const doc = await io.read(file);
  return { io, doc, root: doc.getRoot() };
}
const hash = (a) =>
  a
    ? digest(
        new Uint8Array(
          a.getArray().buffer,
          a.getArray().byteOffset,
          a.getArray().byteLength,
        ),
      )
    : null;
const tris = (p) =>
  (p.getIndices() ?? p.getAttribute("POSITION")).getCount() / 3;
export async function analyze(file) {
  const { root } = await open(file);
  let triangles = 0;
  const parts = [];
  const scene = root.getDefaultScene() ?? root.listScenes()[0];
  assert(scene, "No scene");
  scene.traverse((n) => {
    for (const p of n.getMesh()?.listPrimitives() ?? []) {
      assert(p.getMode() === 4, "Only triangles supported");
      triangles += tris(p);
      parts.push({
        name: n.getName(),
        parent: n.getParentNode()?.getName(),
        matrix: n.getWorldMatrix(),
        material: p.getMaterial()?.getName(),
        triangles: tris(p),
        indices: hash(p.getIndices()),
        attributes: Object.fromEntries(
          p
            .listSemantics()
            .sort()
            .map((k) => [k, hash(p.getAttribute(k))]),
        ),
        targets: p.listTargets().map((t) =>
          t
            .listSemantics()
            .sort()
            .map((k) => [k, hash(t.getAttribute(k))]),
        ),
        skin: n
          .getSkin()
          ?.listJoints()
          .map((j) => j.getName()),
      });
    }
  });
  const clips = root.listAnimations().map((a) => ({
    name: a.getName(),
    channels: a.listChannels().map((c) => {
      const s = c.getSampler();
      return [
        c.getTargetNode()?.getName(),
        c.getTargetPath(),
        s.getInterpolation(),
        hash(s.getInput()),
        hash(s.getOutput()),
      ];
    }),
  }));
  const images = [];
  for (const t of root.listTextures()) {
    const data = t.getImage();
    if (!data) continue;
    const [width, height] = t.getSize() ?? [null, null];
    images.push({
      width,
      height,
      type: t.getMimeType(),
      bytes: data.byteLength,
      sha256: digest(data),
    });
  }
  return {
    bytes: statSync(file).size,
    sha256: digest(readFileSync(file)),
    triangles,
    parts,
    clips,
    images,
    rgba8MipMiB: images.every((i) => i.width && i.height)
      ? images.reduce((s, i) => s + (i.width * i.height * 16) / 3, 0) / 1048576
      : null,
  };
}
export async function compare(a, b) {
  const [x, y] = await Promise.all([analyze(a), analyze(b)]);
  const same = (k) => JSON.stringify(x[k]) === JSON.stringify(y[k]);
  return {
    sameFile: x.sha256 === y.sha256,
    sameMeshRecords: same("parts"),
    sameAnimationChannels: same("clips"),
    sameTextures: same("images"),
    triangles: [x.triangles, y.triangles],
    bytes: [x.bytes, y.bytes],
    clips: [x.clips.length, y.clips.length],
    requiresVisualReview: true,
  };
}
export async function reduce(file, out, target, weight, allowSeams = false) {
  assert(
    Number.isSafeInteger(target) &&
      target > 0 &&
      Number.isFinite(weight) &&
      weight > 0,
    "Positive target and UV weight required",
  );
  const { root, io, doc } = await open(file);
  doc.setLogger(new Logger(Logger.Verbosity.WARN));
  const parts = root.listMeshes().flatMap((m) => m.listPrimitives());
  assert(
    !root.listAnimations().length && !root.listSkins().length && parts.length,
    "Use a nonanimated static source",
  );
  assert(
    !root
      .listExtensionsUsed()
      .some((x) => /compression|meshopt/.test(x.extensionName)),
    "Use uncompressed source",
  );
  const total = parts.reduce((s, p) => s + tris(p), 0);
  const errors = [];
  let relaxed = false;
  for (const p of parts) {
    const pos = p.getAttribute("POSITION"),
      uv = p.getAttribute("TEXCOORD_0"),
      idx = p.getIndices();
    assert(
      idx &&
        p.getMode() === 4 &&
        pos.getArray() instanceof Float32Array &&
        uv?.getArray() instanceof Float32Array &&
        !p.listTargets().length,
      "Indexed static triangles and float position/UV0 required",
    );
    const n = Math.max(1, Math.floor((target * tris(p)) / total));
    if (n >= tris(p)) continue;
    const simplify = (flags) =>
      M.simplifyWithAttributes(
        new Uint32Array(idx.getArray()),
        pos.getArray(),
        3,
        uv.getArray(),
        2,
        [weight, weight],
        null,
        n * 3,
        1,
        flags,
      );
    let [f, error] = simplify(["RegularizeLight"]);
    if (allowSeams && f.length > n * 3) {
      const alt = simplify(["RegularizeLight", "Permissive"]);
      if (alt[0].length && alt[0].length < f.length) {
        [f, error] = alt;
        relaxed = true;
      }
    }
    assert(f.length > 0, "Reduction removed a primitive");
    p.setIndices(idx.clone().setArray(f));
    compactPrimitive(p);
    errors.push(error);
  }
  await doc.transform(
    prune({ keepAttributes: true, keepLeaves: true, keepExtras: true }),
  );
  const after = parts.reduce((s, p) => s + tris(p), 0);
  writeFileSync(out, await io.writeBinary(doc), { flag: "wx" });
  return {
    sourceTriangles: total,
    target,
    after,
    withinBudget: after <= target,
    weight,
    errors,
    relaxed,
    review: "Check silhouette, UV stretch and in-scene contacts",
  };
}
export function budget({ limit, assets }) {
  assert(
    Number.isSafeInteger(limit) &&
      limit > 0 &&
      assets.length &&
      new Set(assets.map((a) => a.id)).size === assets.length,
    "Invalid budget",
  );
  let left = limit;
  const rows = assets.map(
    ({ id, triangles, instances = 1, area, priority = 1, min = 1 }) => {
      assert(
        id &&
          [triangles, instances, min].every(
            (x) => Number.isSafeInteger(x) && x > 0,
          ) &&
          min <= triangles &&
          area > 0 &&
          priority > 0 &&
          Number.isFinite(area * priority),
        "Invalid asset budget",
      );
      left -= min * instances;
      return {
        id,
        triangles,
        instances,
        target: min,
        weight: Math.sqrt(area) * priority * instances,
      };
    },
  );
  assert(left >= 0, "Minimum exceeds budget");
  while (left > 0) {
    const open = rows.filter(
      (r) => r.target < r.triangles && r.instances <= left,
    );
    if (!open.length) break;
    const sum = open.reduce((s, r) => s + r.weight, 0),
      start = left;
    for (const r of open) {
      const n = Math.min(
        r.triangles - r.target,
        Math.floor((start * r.weight) / sum / r.instances),
      );
      r.target += n;
      left -= n * r.instances;
    }
    if (start === left) {
      const r = open.sort((a, b) => b.weight - a.weight)[0];
      r.target++;
      left -= r.instances;
    }
  }
  return { limit, placed: limit - left, assets: rows };
}
export async function imageCompare(a, b) {
  async function read(file) {
    return sharp(file)
      .removeAlpha()
      .toColourspace("srgb")
      .raw()
      .toBuffer({ resolveWithObject: true });
  }
  const [x, y] = await Promise.all([read(a), read(b)]);
  assert(
    x.info.width === y.info.width && x.info.height === y.info.height,
    "Need equal viewport sizes",
  );
  let d = 0;
  for (let i = 0; i < x.data.length; i++) d += Math.abs(x.data[i] - y.data[i]);
  return {
    width: x.info.width,
    height: x.info.height,
    meanAbsoluteChannelDifference: d / x.data.length,
    requiresVisualReview: true,
  };
}
