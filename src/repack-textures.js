import { BufferUtils, GLB_BUFFER } from "@gltf-transform/core";
import { assert } from "./request.js";

// Avoid a second lossy Meshopt encode of already packed geometry and animation.
// Only embedded images and physical byte offsets may change.
export function repackTextures({ json, resources }, textures) {
  const bin = resources[GLB_BUFFER];
  assert(bin && !json.buffers[0].uri, "expected an embedded GLB buffer");
  assert(json.images.length === textures.length, "unexpected image count");
  const replacements = new Map();
  for (const [index, image] of json.images.entries()) {
    const view = json.bufferViews[image.bufferView];
    assert(view?.buffer === 0 && !view.extensions?.EXT_meshopt_compression,
      "expected an embedded uncompressed image view");
    assert(!replacements.has(view), "shared image buffer view is unsupported");
    const texture = textures[index];
    image.mimeType = texture.getMimeType();
    replacements.set(view, texture.getImage());
  }
  const chunks = [];
  let length = 0;
  function append(view) {
    if (!view || view.buffer !== 0) return;
    const offset = view.byteOffset ?? 0;
    assert(offset + view.byteLength <= bin.length, "invalid GLB buffer range");
    const data = replacements.get(view) ?? bin.subarray(offset, offset + view.byteLength);
    view.byteOffset = length;
    view.byteLength = data.byteLength;
    const padded = BufferUtils.pad(data, 0);
    chunks.push(padded);
    length += padded.byteLength;
  }
  for (const view of json.bufferViews) {
    append(view);
    append(view.extensions?.EXT_meshopt_compression);
  }
  json.buffers[0].byteLength = length;
  const text = BufferUtils.pad(Buffer.from(JSON.stringify(json)), 0x20);
  const header = Buffer.alloc(20), binaryHeader = Buffer.alloc(8);
  header.write("glTF");
  header.writeUInt32LE(2, 4);
  header.writeUInt32LE(28 + text.byteLength + length, 8);
  header.writeUInt32LE(text.byteLength, 12);
  header.write("JSON", 16);
  binaryHeader.writeUInt32LE(length);
  binaryHeader.write("BIN\0", 4);
  return Buffer.concat([header, text, binaryHeader, ...chunks]);
}
