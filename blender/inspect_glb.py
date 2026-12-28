#!/usr/bin/env python3
"""Inspect GLB metadata and embedded texture headers, without decoding compressed meshes."""
import argparse
import hashlib
import json
import struct
from pathlib import Path


def dimensions(blob, mime):
    if mime == 'image/png' and blob[:8] == b'\x89PNG\r\n\x1a\n' and len(blob) >= 24:
        return struct.unpack('>II', blob[16:24])
    if mime == 'image/ktx2' and blob[:12] == b'\xabKTX 20\xbb\r\n\x1a\n' and len(blob) >= 28:
        return struct.unpack('<II', blob[20:28])
    if mime == 'image/jpeg' and blob[:2] == b'\xff\xd8':
        offset = 2
        sof = {0xC0, 0xC1, 0xC2, 0xC3, 0xC5, 0xC6, 0xC7, 0xC9, 0xCA, 0xCB, 0xCD, 0xCE, 0xCF}
        while offset + 3 < len(blob):
            if blob[offset] != 255:
                offset += 1
                continue
            while offset < len(blob) and blob[offset] == 255:
                offset += 1
            if offset >= len(blob):
                break
            marker = blob[offset]
            offset += 1
            if marker in (0xD8, 0xD9, 0x01) or 0xD0 <= marker <= 0xD7:
                continue
            if offset + 2 > len(blob):
                break
            length = int.from_bytes(blob[offset:offset + 2], 'big')
            if length < 2 or offset + length > len(blob):
                break
            if marker in sof and length >= 7:
                height, width = struct.unpack('>HH', blob[offset + 3:offset + 7])
                return width, height
            if marker == 0xDA:
                break
            offset += length
    if mime == 'image/webp' and blob[:4] == b'RIFF' and blob[8:12] == b'WEBP':
        offset = 12
        while offset + 8 <= len(blob):
            kind = blob[offset:offset + 4]
            length = int.from_bytes(blob[offset + 4:offset + 8], 'little')
            block = blob[offset + 8:offset + 8 + length]
            if kind == b'VP8X' and len(block) >= 10:
                return 1 + int.from_bytes(block[4:7], 'little'), 1 + int.from_bytes(block[7:10], 'little')
            if kind == b'VP8 ' and len(block) >= 10 and block[3:6] == b'\x9d\x01\x2a':
                w, h = struct.unpack('<HH', block[6:10])
                return w & 0x3FFF, h & 0x3FFF
            if kind == b'VP8L' and len(block) >= 5 and block[0] == 0x2F:
                bits = int.from_bytes(block[1:5], 'little')
                return 1 + (bits & 0x3FFF), 1 + ((bits >> 14) & 0x3FFF)
            offset += 8 + length + (length % 2)
    return None


def rgba_mips(size):
    w, h = size
    if w <= 0 or h <= 0:
        raise ValueError('Invalid texture size')
    count = 0
    while True:
        count += w * h * 4
        if w == h == 1:
            return count
        w, h = max(w // 2, 1), max(h // 2, 1)


def inspect(path):
    blob = path.read_bytes()
    if len(blob) < 20 or struct.unpack('<4sII', blob[:12]) != (b'glTF', 2, len(blob)):
        raise ValueError('Not a valid GLB v2 header/length')
    offset, document, binary = 12, None, b''
    while offset < len(blob):
        if offset + 8 > len(blob):
            raise ValueError('Truncated GLB chunk header')
        length, kind = struct.unpack('<I4s', blob[offset:offset + 8])
        offset += 8
        if offset + length > len(blob):
            raise ValueError('Truncated GLB chunk')
        chunk = blob[offset:offset + length]
        offset += length
        if kind == b'JSON':
            document = json.loads(chunk)
        elif kind == b'BIN\x00':
            binary = chunk
    if document is None:
        raise ValueError('Missing GLB JSON chunk')
    nodes = document.get('nodes', [])
    meshes = document.get('meshes', [])
    accessors = document.get('accessors', [])
    scenes = document.get('scenes', [])
    if not scenes:
        raise ValueError('Missing scene graph; cannot count placed instances')
    roots = scenes[document.get('scene', 0)].get('nodes', [])
    rows = []
    def visit(index, ancestors):
        if index in ancestors:
            raise ValueError('Scene graph cycle')
        node = nodes[index]
        if 'mesh' in node:
            mesh = meshes[node['mesh']]
            triangles = 0
            non_triangles = 0
            for p in mesh.get('primitives', []):
                accessor = p.get('indices', p.get('attributes', {}).get('POSITION'))
                count = accessors[accessor]['count']
                mode = p.get('mode', 4)
                if mode == 4:
                    if count % 3:
                        raise ValueError('Triangle primitive count is not divisible by 3')
                    triangles += count // 3
                elif mode in (5, 6):
                    triangles += max(count - 2, 0)
                else:
                    non_triangles += 1
            rows.append({'node': index, 'name': node.get('name'), 'asset_id': node.get('extras', {}).get('assetId', node.get('extras', {}).get('collectible')),
                         'mesh': node['mesh'], 'triangles': triangles,
                         'primitives': len(mesh.get('primitives', [])), 'non_triangle_primitives': non_triangles})
        for child in node.get('children', []):
            visit(child, ancestors | {index})
    for node in roots:
        visit(node, set())
    images = []
    for i, img in enumerate(document.get('images', [])):
        size = None
        mime = img.get('mimeType')
        if 'bufferView' in img:
            view = document['bufferViews'][img['bufferView']]
            if view.get('buffer', 0) != 0:
                raise ValueError('Unsupported image buffer')
            start, length = view.get('byteOffset', 0), view['byteLength']
            if start < 0 or start + length > len(binary):
                raise ValueError('Image bufferView out of bounds')
            size = dimensions(binary[start:start + length], mime)
        images.append({'index': i, 'mime': mime, 'dimensions': size,
                       'external_or_data_uri': 'uri' in img,
                       'rgba8_with_mips_bytes': rgba_mips(size) if size and mime != 'image/ktx2' else None})
    estimates = [i['rgba8_with_mips_bytes'] for i in images]
    return {'path': str(path.resolve()), 'sha256': hashlib.sha256(blob).hexdigest(), 'bytes': len(blob),
            'placed_triangles': sum(r['triangles'] for r in rows), 'mesh_instances': len(rows),
            'primitive_instances': sum(r['primitives'] for r in rows), 'objects': rows, 'images': images,
            'extensions_required': document.get('extensionsRequired', []),
            'all_embedded_images_rgba8_mips_bytes': sum(estimates) if all(v is not None for v in estimates) else None,
            'structural_only': True,
            'limitations': ['Accessor metadata counts; no Draco/Meshopt decoding or visual validation.',
                'Default scene node instances only; runtime instancing/LOD/multipass draw counts require renderer measurement.',
                'RGBA8 assumes every listed image resident once with full mipmaps; excludes geometry/framebuffers and other assets.',
                'KTX2 transcode memory and external/data-URI images need separate inspection.']}


def main():
    p = argparse.ArgumentParser(description=__doc__)
    p.add_argument('glb', type=Path)
    args = p.parse_args()
    try:
        print(json.dumps(inspect(args.glb), ensure_ascii=False, indent=2))
    except (OSError, ValueError, KeyError, IndexError, TypeError, struct.error) as e:
        print(json.dumps({'error': str(e)}, ensure_ascii=False))
        return 1
    return 0


if __name__ == '__main__':
    raise SystemExit(main())
