import { stat } from 'node:fs/promises';
import { resolve } from 'node:path';
import { NodeIO, PropertyType } from '@gltf-transform/core';
import { ALL_EXTENSIONS } from '@gltf-transform/extensions';
import { unpartition, dedup, resample, prune, sparse, meshopt, draco } from '@gltf-transform/functions';
import { MeshoptDecoder, MeshoptEncoder } from 'meshoptimizer';
import draco3d from 'draco3dgltf';
export async function optimizeScene({ input, out, compression = 'meshopt' }) {
 if (!['meshopt','draco'].includes(compression)) throw new Error('compression must be meshopt or draco');
 if(resolve(input)===resolve(out))throw new Error('Use a distinct output path');
 await Promise.all([MeshoptDecoder.ready,MeshoptEncoder.ready]);
 const io=new NodeIO().registerExtensions(ALL_EXTENSIONS).registerDependencies({'meshopt.decoder':MeshoptDecoder,'meshopt.encoder':MeshoptEncoder,'draco3d.decoder':await draco3d.createDecoderModule(),'draco3d.encoder':await draco3d.createEncoderModule()});
 const doc=await io.read(input);
 // Preserve named node/material ownership and external appearance mappings.
 await doc.transform(unpartition(),dedup({propertyTypes:[PropertyType.ACCESSOR,PropertyType.TEXTURE]}),resample(),prune({propertyTypes:[PropertyType.ACCESSOR,PropertyType.TEXTURE,PropertyType.BUFFER],keepAttributes:true,keepLeaves:true,keepExtras:true}),sparse());
 await doc.transform(compression==='meshopt'?meshopt({encoder:MeshoptEncoder,level:'high',quantizePosition:16,quantizeTexcoord:16,quantizeNormal:12}):draco({quantizePosition:16,quantizeTexcoord:16,quantizeNormal:12}));
 await io.write(out,doc);
 return {input,out,compression,beforeBytes:(await stat(input)).size,afterBytes:(await stat(out)).size,clips:doc.getRoot().listAnimations().map(a=>a.getName())};
}
