import {Color, Vector4} from 'three';

// Display swatches are sRGB. Three converts them to linear light for interpolation.
export const creamPreset = Object.freeze({
  shadow: '#c27961', midtone: '#ead8b8', highlight: '#fff8ef', emission: '#fff2c2',
  exposure: 0.08, contrast: 0.98, detail: 0.89, saturation: 0, relief: 1.18, grain: 0.51, rim: 0.13, glow: 1.29,
});
export const clayRanges = {
  exposure: [-1, 1], contrast: [0.3, 1.8], detail: [0, 1.5], saturation: [0, 1],
  relief: [0, 2], grain: [0, 1], rim: [0, 0.5], glow: [0, 2],
};

export function sanitizeClay(values = {}) {
  const result = {...creamPreset};
  for (const key of Object.keys(result)) {
    const v = values?.[key], range = clayRanges[key];
    if (range && Number.isFinite(v)) result[key] = Math.min(range[1], Math.max(range[0], v));
    if (!range && typeof v === 'string' && /^#[0-9a-f]{6}$/i.test(v)) result[key] = v;
  }
  return result;
}

// Uniform objects are shared across parts and kept alive through slider updates.
export function createClayControls({settings, lights = []} = {}) {
  const uniforms = {};
  function update(values) {
    for (const [key, value] of Object.entries(sanitizeClay(values))) {
      const u = uniforms['clay_' + key] ||= {value: typeof value === 'string' ? new Color() : 0};
      if (typeof value === 'string') u.value.set(value);
      else u.value = value;
    }
  }
  update(settings);
  if (!Array.isArray(lights) || lights.length > 4) throw new Error('白模支持最多 4 处局部暖光');
  const points = lights.map(({position, radius}) => {
    if (!Array.isArray(position) || position.length !== 3 || !position.every(Number.isFinite) ||
        !Number.isFinite(radius) || radius <= 0) throw new Error('白模灯光位置或半径无效');
    return new Vector4(...position, radius);
  });
  if (points.length) uniforms.clay_lights = {value: points};
  return {uniforms, update, count: points.length};
}

const surface = /* glsl */ `
varying vec3 vClayNormal;
uniform vec3 clay_shadow, clay_midtone, clay_highlight, clay_emission;
uniform float clay_fabric, clay_grain, clay_emitter;
uniform float clay_exposure, clay_contrast, clay_detail, clay_saturation;
uniform float clay_relief, clay_rim, clay_glow, uReveal, uFocus;
#if CLAY_LIGHTS > 0
  uniform vec4 clay_lights[CLAY_LIGHTS];
  varying vec3 vClayPosition;
#endif

vec3 creamSurface(vec3 base) {
  // Compressed brightness keeps printed patterns without copying pigment darkness.
  vec3 c = sqrt(max(base, vec3(0.0)));
  float peak = max(max(c.r, c.g), c.b);
  float value = mix(dot(c, vec3(.28,.56,.16)), peak, .32);
  // Keep pigment shadows readable while retaining fine texture in the midtones.
  float tone = .535 + (value - .74) * clay_detail * 1.34;
  tone += clay_detail * .34 * (1.0 - smoothstep(.0,.64,value));
  #ifdef USE_MAP
    // Fixed UV grain, attenuated under minification to avoid crawling on fabric.
    vec2 uv = mat2(.8, .6, -.6, .8) * vMapUv * 430.0;
    float footprint = length(fwidth(uv));
    vec3 h = fract(floor(uv).xyx * vec3(.1031,.1030,.0973));
    h += dot(h, h.yzx + 33.33);
    float grain = fract((h.x + h.y) * h.z) - .5;
    tone += clay_fabric * clay_grain * grain * .30 * (1.0 - smoothstep(.85,3.0,footprint));
  #endif
  vec3 n = vClayNormal * inversesqrt(max(dot(vClayNormal,vClayNormal), 1e-8));
  #ifdef DOUBLE_SIDED
    if (!gl_FrontFacing) n = -n;
  #endif
  // Broad studio key, gentle fill and a grazing highlight, in view space.
  float key = dot(n, vec3(.54,.75,.38));
  float rim = 1.0 - abs(n.z);
  tone += clay_relief * (.29 * key - .128) + clay_rim * rim * rim;
  tone -= clay_relief * .095 * max(0.0, -n.y);
  tone = clamp((tone - .50) * clay_contrast + .50, 0.0, 1.0);
  vec3 cream = mix(clay_shadow, clay_midtone, min(tone * 2.0, 1.0));
  cream = mix(cream, clay_highlight, max(tone * 2.0 - 1.0, 0.0));
  cream = mix(cream, base, clay_saturation);
  #if CLAY_LIGHTS > 0
    float bounce = 0.0;
    for (int i = 0; i < CLAY_LIGHTS; ++i) {
      vec3 offset = (vClayPosition - clay_lights[i].xyz) / clay_lights[i].w;
      float falloff = max(0.0, 1.0 - dot(offset, offset));
      bounce += falloff * falloff;
    }
    cream += clay_glow * bounce * clay_emission * vec3(.50,.24,.046) * (1.0 - clay_emitter);
  #endif
  float lit = clay_emitter * smoothstep(.56,.90,value) * smoothstep(.24,.66,c.b);
  float diffusion = .66 - .31*n.y;
  cream = mix(cream, clay_emission, min(.97, lit * diffusion * clay_glow));
  return clamp(cream * exp2(clay_exposure), 0.0, 1.0);
}
`;

export function installClayShader(material, controls, part, reveal, focus) {
  const {count, uniforms} = controls;
  material.defines = {...material.defines, CLAY_LIGHTS: count};
  material.customProgramCacheKey = () => 'collectible-cream-v1-' + count;
  material.onBeforeCompile = shader => {
    Object.assign(shader.uniforms, uniforms, {
      uReveal: reveal, uFocus: focus,
      clay_emitter: {value: part.clayEmitter ? 1 : 0},
      clay_fabric: {value: part.clayFabric ? 1 : 0},
    });
    // MeshBasicMaterial normally skips normals on static meshes. Retain Three's
    // actual skinned/morphed normal path for animated meshes.
    shader.vertexShader = 'varying vec3 vClayNormal;\n' + (count ? 'varying vec3 vClayPosition;\n' : '') +
      shader.vertexShader.replace('#if defined ( USE_ENVMAP ) || defined ( USE_SKINNING )', '#if 1')
        .replace('#include <project_vertex>', `
          #include <project_vertex>
          vClayNormal = normalize(transformedNormal);
          ${count ? 'vClayPosition = (modelMatrix * vec4(transformed, 1.0)).xyz;' : ''}
        `);
    shader.fragmentShader = shader.fragmentShader
      .replace('#include <uv_pars_fragment>', '#include <uv_pars_fragment>\n' + surface)
      .replace('#include <map_fragment>', `
        #include <map_fragment>
        if (uReveal < 1.0) {
          diffuseColor.rgb = mix(creamSurface(diffuseColor.rgb), diffuseColor.rgb, uReveal);
        }
      `)
      .replace('#include <opaque_fragment>', 'outgoingLight += vec3(.22,.12,.025)*uFocus;\n#include <opaque_fragment>');
  };
}
