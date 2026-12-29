import { createHash, randomUUID } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { basename, dirname, extname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";
import { NodeIO } from "@gltf-transform/core";
import { ALL_EXTENSIONS } from "@gltf-transform/extensions";
import { MeshoptDecoder } from "meshoptimizer";
import { repackTextures } from "./repack-textures.js";
import { listTextureSlots, compressTexture } from "@gltf-transform/functions";
import sharp from "sharp";
import { assert } from "./request.js";

const GLTF_CLI = fileURLToPath(
  new URL("../bin/cli.js", import.meta.resolve("@gltf-transform/cli")),
);
const SLOT_FLAGS = Object.freeze({
  baseColorTexture: "baseColor",
  normalTexture: "normal",
  metallicRoughnessTexture: "metallicRoughness",
  occlusionTexture: "occlusion",
  emissiveTexture: "emissive",
});

async function losslessPng(textures, name) {
  const matches = textures.filter(t => t.getName() === name);
  assert(name && matches.length === 1, "expected one named texture: " + name);
  const [texture] = matches;
  const original = texture.getImage();
  assert(original && texture.getMimeType() === "image/png", "expected an embedded PNG");
  const { width, height, depth, pages } = await sharp(original).metadata();
  assert(depth === "uchar" && (pages ?? 1) === 1, "expected a static 8-bit PNG");
  const packed = await sharp(original).png({ compressionLevel: 9, adaptiveFiltering: true }).toBuffer();
  assert(packed.length < original.byteLength, "lossless PNG did not reduce size");
  const decode = bytes => sharp(bytes).ensureAlpha().raw().toBuffer();
  assert((await decode(original)).equals(await decode(packed)), "PNG pixel mismatch");
  texture.setImage(packed);
  return { texture: name, slots: listTextureSlots(texture), format: "png",
    before: [width, height], after: [width, height], beforeBytes: original.byteLength,
    afterBytes: packed.length, identicalRGBA: true };
}

export async function resizeTextures(options) {
  const input = resolve(options.input),
    output = resolve(options.out);
  assert(
    existsSync(input) && extname(input).toLowerCase() === ".glb",
    "input must be an existing GLB",
  );
  assert(
    extname(output).toLowerCase() === ".glb" &&
      output !== input &&
      !existsSync(output),
    "output must be a new .glb path different from input",
  );
  const requested = Object.entries(options.sizes ?? {}).filter(
    ([, value]) => value !== undefined,
  );
  const single = options.losslessPng !== undefined;
  if (single) {
    assert(!requested.length && !options.opaqueJpeg && options.jpegQuality === undefined &&
      !Object.keys(options.limits ?? {}).length, "use --lossless-png alone");
  } else {
    assert(requested.length > 0, "set at least one texture size");
  }
  for (const [slot, size] of requested)
    assert(
      Number.isInteger(size) && size >= 128 && size <= 8192,
      `${slot} size must be an integer from 128 to 8192`,
    );

  const { limits = {}, jpegQuality, opaqueJpeg } = options;
  assert(limits && typeof limits === "object" && !Array.isArray(limits), "texture limits must be a name-to-size object");
  for (const [name, size] of Object.entries(limits))
    assert(name && Number.isInteger(size) && size >= 128 && size <= 8192, "invalid texture limit: " + name);
  assert(jpegQuality === undefined || (Number.isInteger(jpegQuality) && jpegQuality >= 1 && jpegQuality <= 100),
    "jpeg quality must be an integer from 1 to 100");
  await MeshoptDecoder.ready;
  const io = new NodeIO().registerExtensions(ALL_EXTENSIONS)
    .registerDependencies({ "meshopt.decoder": MeshoptDecoder });
  const source = readFileSync(input);
  const document = await io.readBinary(source);
  const textures = document.getRoot().listTextures();
  const unmatched = new Set(Object.keys(limits));
  const changes = [];
  if (single) changes.push(await losslessPng(textures, options.losslessPng));
  for (const texture of single ? [] : textures) {
    const slots = listTextureSlots(texture);
    const selected = slots
      .map((slot) => options.sizes[SLOT_FLAGS[slot]])
      .filter((size) => size !== undefined);
    if (!selected.length) continue;
    assert(
      selected.length === slots.length,
      `texture ${texture.getName() || "(unnamed)"} is shared with an unconfigured slot; specify its size too`,
    );
    assert(
      ["image/png", "image/jpeg"].includes(texture.getMimeType()),
      `texture ${texture.getName() || "(unnamed)"} must be PNG or JPEG for resize`,
    );
    const original = texture.getImage();
    assert(
      original,
      `texture ${texture.getName() || "(unnamed)"} has no embedded image`,
    );
    const before = await sharp(original).metadata();
    const name = texture.getName();
    const override = Object.hasOwn(limits, name);
    if (override) assert(unmatched.delete(name), "ambiguous texture name: " + name);
    const limit = override ? limits[name] : Math.max(...selected);
    const shrink = before.width > limit || before.height > limit;
    const baseOnly = slots.length === 1 && slots[0] === "baseColorTexture";
    const convert = baseOnly && opaqueJpeg && before.format === "png" &&
      (!before.hasAlpha || (await sharp(original).stats()).isOpaque);
    const jpeg = baseOnly && (before.format === "jpeg" || convert);
    if (!shrink && !convert && !(jpeg && jpegQuality !== undefined)) continue;
    await compressTexture(texture, {
      encoder: sharp,
      targetFormat: convert ? "jpeg" : before.format,
      ...(shrink && { resize: [limit, limit] }),
      ...(jpeg && jpegQuality !== undefined && { quality: jpegQuality, chromaSubsampling: "4:4:4" }),
    });
    const resized = texture.getImage();
    if (resized === original) continue;
    const after = await sharp(resized).metadata();
    changes.push({
      texture: name,
      beforeBytes: original.byteLength,
      afterBytes: resized.byteLength,
      format: after.format,
      slots,
      before: [before.width, before.height],
      after: [after.width, after.height],
    });
  }
  assert(!unmatched.size, "unknown or unselected texture: " + [...unmatched].join(", "));
  assert(changes.length > 0, "no selected textures needed resizing or compression");

  mkdirSync(dirname(output), { recursive: true });
  const staged = resolve(
    dirname(output),
    `.${basename(output)}.${randomUUID()}.glb`,
  );
  try {
    if (single || document.getRoot().listExtensionsUsed().some(e => e.extensionName === "EXT_meshopt_compression")) {
      writeFileSync(staged, repackTextures(await io.binaryToJSON(source), textures));
    } else {
      await io.write(staged, document);
    }
    const validation = spawnSync(
      process.execPath,
      [GLTF_CLI, "validate", staged],
      { encoding: "utf8" },
    );
    assert(
      !validation.error && validation.status === 0,
      `glTF validation failed: ${(validation.stderr || validation.stdout || "").trim()}`,
    );
    renameSync(staged, output);
  } finally {
    if (existsSync(staged)) rmSync(staged);
  }
  return {
    output,
    inputBytes: statSync(input).size,
    outputBytes: statSync(output).size,
    sha256: createHash("sha256").update(readFileSync(output)).digest("hex"),
    changes,
  };
}
