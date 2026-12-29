#!/usr/bin/env python3
"""Validate collectible-scene-v1 files and bindings; never infer visual acceptance."""
import argparse
import hashlib
import math
import json
import re
import struct
from urllib.parse import unquote, urlsplit
from pathlib import Path
from inspect_glb import inspect, dimensions


def document(path):
    data = path.read_bytes()
    offset = 12
    while offset + 8 <= len(data):
        length, kind = struct.unpack('<I4s', data[offset:offset + 8])
        offset += 8
        if kind == b'JSON':
            return json.loads(data[offset:offset + length])
        offset += length
    raise ValueError('Missing GLB JSON')


def validate(path):
    manifest = json.loads(path.read_text())
    root = path.resolve().parent
    errors = []
    def require(ok, text):
        if not ok:
            errors.append(text)
    def local(value):
        if not isinstance(value, str) or not value:
            raise ValueError('Missing package-relative path')
        url = urlsplit(value)
        if url.scheme or url.netloc or not url.path:
            raise ValueError('Expected package-relative URL')
        value = unquote(url.path)
        resolved = (root / value).resolve()
        if Path(value).is_absolute() or not resolved.is_relative_to(root):
            raise ValueError('Path escapes runtime package: ' + value)
        return resolved
    require(manifest.get('schemaVersion') == 1 and manifest.get('profile') == 'collectible-scene-v1', 'Unsupported contract')
    require(bool(re.fullmatch(r'[a-z0-9]+(?:-[a-z0-9]+)*', manifest.get('sceneId', ''))), 'Invalid sceneId')
    cap = manifest.get('limits', {}).get('maxTextureSize')
    require(type(cap) is int and 0 < cap <= 1024, 'Texture ceiling must be within 1024')
    if type(cap) is not int or cap <= 0:
        return {'passed': False, 'errors': errors}
    model = local(manifest['model']['url'])
    summary = inspect(model)
    require(summary['sha256'] == manifest['model'].get('sha256'), 'Model SHA-256 mismatch')
    require(summary['placed_triangles'] <= manifest['limits'].get('maxTriangles', 200000), 'Triangle maximum exceeded')
    for img in summary['images']:
        require(bool(img['dimensions']) and max(img['dimensions']) <= cap, 'Embedded texture missing dimensions or exceeds limit')
        require(not img['external_or_data_uri'], 'Main GLB color textures must be embedded')
    doc = document(model)
    nodes = doc.get('nodes', [])
    names = [n.get('name') for n in nodes]
    require(all(names) and len(set(names)) == len(names), 'GLB node names must be unique and nonempty')
    materials = doc.get('materials', [])
    require(len({m.get('name') for m in materials}) == len(materials), 'Duplicate material names')
    def descendants(index, ancestors=None):
        ancestors = set() if ancestors is None else ancestors
        if index in ancestors:
            raise ValueError('Node cycle')
        found = {index}
        for c in nodes[index].get('children', []):
            found |= descendants(c, ancestors | {index})
        return found
    def image_ok(value):
        data = local(value).read_bytes()
        mime = 'image/png' if data.startswith(b'\x89PNG') else 'image/jpeg' if data.startswith(b'\xff\xd8') else 'image/webp' if data.startswith(b'RIFF') else 'image/ktx2'
        size = dimensions(data, mime)
        require(bool(size) and max(size) <= cap, 'External image missing dimensions or exceeds limit: ' + value)
    rendering = manifest.get('rendering', {})
    shader = rendering.get('inactiveAppearance') == 'clay-shader'
    if shader:
        require(rendering.get('profile') == 'baked-unlit', 'Clay shader requires baked-unlit')
        config = rendering.get('clayShader', {})
        if not isinstance(config, dict):
            raise ValueError('Invalid clayShader configuration')
        lights = config.get('lights', [])
        if not isinstance(lights, list) or len(lights) > 4:
            raise ValueError('Expected up to four clay lights')
        def number(v):
            return type(v) in (float, int) and math.isfinite(v)
        for light in lights:
            pos = light.get('position') if isinstance(light, dict) else None
            require(isinstance(pos, list) and len(pos) == 3 and all(map(number, pos))
                    and number(light.get('radius')) and light['radius'] > 0, 'Invalid clay light')
        settings = config.get('settings', {})
        ranges = dict(exposure=(-1,1), contrast=(.3,1.8), detail=(0,1.5), saturation=(0,1),
                      relief=(0,2), grain=(0,1), rim=(0,.5), glow=(0,2))
        if not isinstance(settings, dict):
            raise ValueError('Invalid clay settings')
        for k,v in settings.items():
            if k in ('shadow','midtone','highlight','emission'):
                require(isinstance(v,str) and re.fullmatch(r'#[0-9a-fA-F]{6}',v), 'Invalid clay color ' + k)
            else:
                require(k in ranges and number(v) and ranges[k][0] <= v <= ranges[k][1], 'Invalid clay parameter ' + k)
    env = manifest.get('environment', {})
    if env.get('atlas'):
        image_ok(env['atlas'])
    assets = manifest.get('assets', [])
    ids = [a.get('id') for a in assets]
    require(bool(assets) and len(set(ids)) == len(ids), 'Empty or duplicate asset IDs')
    orders = [a.get('order') for a in assets]
    require(all(type(o) is int and o >= 0 for o in orders) and len(set(orders)) == len(orders), 'Orders must be distinct nonnegative integers')
    declared_meshes = set()
    declared_clips = set()
    animation_names = [a.get('name') for a in doc.get('animations', [])]
    require(len(animation_names) == len(set(animation_names)), 'Duplicate animation clip names')
    for asset in assets:
        aid = asset['id']
        require(bool(re.fullmatch(r'asset_\d{3,}', aid)), 'Invalid asset ID: ' + aid)
        require(asset.get('node') == aid and asset.get('motionNode') == aid + '__motion', 'Incorrect root/motion names: ' + aid)
        if aid not in names or asset.get('motionNode') not in names:
            errors.append('Missing asset root/motion node: ' + aid)
            continue
        index, motion = names.index(aid), names.index(asset['motionNode'])
        require(motion in nodes[index].get('children', []), 'Motion group must be under placement root: ' + aid)
        subtree = descendants(motion)
        require(nodes[index].get('extras', {}).get('assetId') == aid, 'Root missing assetId: ' + aid)
        require(unquote(urlsplit(asset.get('thumbnail', '')).path) in {f'thumbnails/{aid}.webp', f'thumbnails/{aid}.png'}, 'Incorrect thumbnail name: ' + aid)
        image_ok(asset['thumbnail'])
        require(bool(asset.get('parts')), 'Asset has no parts: ' + aid)
        for part in asset.get('parts', []):
            name = part['node']
            require(bool(re.fullmatch(re.escape(aid) + r'__mesh_\d{2,}', name)), 'Incorrect mesh node name: ' + name)
            require(name not in declared_meshes, 'Mesh assigned twice: ' + name)
            declared_meshes.add(name)
            if name not in names:
                errors.append('Missing mesh node: ' + name)
                continue
            part_index = names.index(name)
            node = nodes[part_index]
            require(part_index in subtree and node.get('extras', {}).get('assetId') == aid, 'Mesh ownership mismatch: ' + name)
            mesh = doc['meshes'][node['mesh']]
            require(mesh.get('name') == name and len(mesh.get('primitives', [])) == 1, 'Mesh must have one named primitive: ' + name)
            mat = materials[mesh['primitives'][0]['material']]
            require(mat.get('name') == part.get('material'), 'Material binding mismatch: ' + name)
            require(bool(re.fullmatch(re.escape(aid) + r'__mat_\d{2,}', part.get('material', ''))), 'Incorrect material name: ' + name)
            require(part.get('texCoord') == 0, 'v1 renderer requires TEXCOORD_0')
            if shader:
                for flag in ('clayEmitter','clayFabric'):
                    require(type(part.get(flag,False)) is bool, 'Invalid '+flag+' on '+name)
            else:
                url = part.get('inactiveTexture')
                if isinstance(url,str) and url.startswith(f'textures/clay/{part["material"]}.'):
                    image_ok(url)
                else:
                    errors.append('Missing or invalid inactiveTexture on '+name)
        clips = asset.get('animations', {})
        require(set(clips) == {'activate', 'idle', 'deactivate'}, 'Declare all three animation events (use null if absent)')
        for event, name in clips.items():
            if name is None:
                continue
            require(name == aid + '__' + event, 'Incorrect clip name: ' + str(name))
            declared_clips.add(name)
            if name not in animation_names:
                errors.append('Declared animation is missing: ' + name)
                continue
            clip = doc['animations'][animation_names.index(name)]
            require(bool(clip.get('channels')), 'Empty animation: ' + name)
            require(all(c.get('target', {}).get('node') in subtree for c in clip.get('channels', [])), 'Animation targets another asset or placement root: ' + name)
    require(declared_meshes == {n.get('name') for n in nodes if 'mesh' in n}, 'Unmapped/missing mesh nodes')
    require(declared_clips == set(animation_names), 'Undeclared clips in GLB')
    return {'passed': not errors, 'errors': errors, 'sceneId': manifest.get('sceneId'), 'assets': len(assets),
            'clips': animation_names, 'maxTextureSize': cap, 'placed_triangles': summary['placed_triangles'],
            'limitations': ['Metadata/binding validation only; decode, render and sample actual clips separately.',
                'Validate optional variants separately and compare geometry, UVs and world transforms.']}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('manifest', type=Path)
    args = parser.parse_args()
    try:
        result = validate(args.manifest)
    except (OSError, ValueError, KeyError, IndexError, TypeError, struct.error) as error:
        result = {'passed': False, 'errors': [str(error)]}
    print(json.dumps(result, ensure_ascii=False, indent=2))
    return 0 if result['passed'] else 1


if __name__ == '__main__':
    raise SystemExit(main())
