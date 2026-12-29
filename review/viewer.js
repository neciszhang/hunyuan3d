import * as T from "three";
import { GLTFLoader } from "three/addons/loaders/GLTFLoader.js";
import { MeshoptDecoder } from "three/addons/libs/meshopt_decoder.module.js";
import { createClayControls, clayRanges, sanitizeClay } from "./clayShader.js";
import { createSceneMaterial } from "./materials.js";
import { createActivationController } from "./activation.js";
const $ = (id) => document.getElementById(id),
  params = new URLSearchParams(location.search);
const get = async (path) => {
  const r = await fetch(path);
  if (!r.ok) throw Error(path);
  return r.json();
};
window.addEventListener(
  "unhandledrejection",
  (e) => ($("loading").textContent = String(e.reason)),
);
const c = await get("/config.json"),
  capture = params.has("capture");
const tier = params.get("tier") || c.selected,
  compare = capture
    ? "solo"
    : params.get("compare") || (c.design ? "design" : "original");
const path = (k) => "/" + k + "/";
const config = await get(path(tier) + "scene.manifest.json");
const ids = config.assets.map((a) => a.id),
  key = "collection-" + config.sceneId + "-" + config.model.sha256;
const home = config.reviewCamera || {
  target: config.camera?.target || [0, 1, 0],
  yaw: 0.15,
  pitch: 0.3,
  distance: 30,
  halfHeight: (config.camera?.frameHeight || 6) / 2,
  halfWidth: (config.camera?.frameWidth || 6) / 2,
};
let camera = structuredClone(home),
  settings = sanitizeClay(config.rendering.clayShader?.settings);
let active = ids;
if (!capture) {
  try {
    const stored = JSON.parse(localStorage.getItem(key));
    if (Array.isArray(stored)) active = ids.filter((x) => stored.includes(x));
  } catch {}
}
let playing = !capture,
  elapsed = 0,
  dirty = true,
  previous = performance.now(),
  mode = "";
document.body.classList.toggle("solo", compare === "solo");
document.body.classList.toggle("capture", capture);
$("left").hidden = compare === "solo";
$("title").textContent = config.displayName || config.sceneId;
$("compare").value = compare;
$("compare").querySelector("[value=design]").disabled = !c.design;
$("compare").querySelector("[value=baseline]").disabled = !c.baseline;
$("ref").textContent = $("compare").selectedOptions[0]?.textContent;
if (compare === "design") {
  $("design").hidden = false;
  $("design").src = "/reference.png";
}
const labels = {
  original: "原始",
  balanced: "均衡",
  compact: "轻量",
  repair: "细节修复",
};
for (const row of c.rows)
  $("tier").add(
    new Option(
      labels[row.tier] +
        (row.tier === c.selected ? " · 推荐" : "") +
        "　" +
        (row.bytes / 1e6).toFixed(2) +
        " MB",
      row.tier,
    ),
  );
$("tier").value = tier;
$("label").textContent = $("tier").selectedOptions[0].text;
for (const id of ["compare", "tier"])
  $(id).onchange = () => {
    params.set(id, $(id).value);
    location.search = params;
  };
async function load(k, canvas) {
  canvas.hidden = false;
  const m = await get(path(k) + "scene.manifest.json");
  const gltf = await new GLTFLoader()
    .setMeshoptDecoder(MeshoptDecoder)
    .loadAsync(path(k) + m.model.url);
  const scene = new T.Scene(),
    cam = new T.PerspectiveCamera();
  const r = new T.WebGLRenderer({
    canvas,
    antialias: true,
    preserveDrawingBuffer: capture,
  });
  r.setPixelRatio(capture ? 1 : Math.min(devicePixelRatio, 2));
  scene.add(gltf.scene);
  const clay =
    m.rendering.inactiveAppearance === "clay-shader"
      ? createClayControls(m.rendering.clayShader)
      : null;
  const parts = await Promise.all(
    m.assets.flatMap((a) =>
      a.parts.map(async (part) => {
        const obj = scene.getObjectByName(part.node),
          reveal = { value: 0 };
        let inactiveTexture;
        if (!clay) {
          inactiveTexture = await new T.TextureLoader().loadAsync(
            path(k) + part.inactiveTexture,
          );
          inactiveTexture.flipY = false;
          inactiveTexture.colorSpace = T.SRGBColorSpace;
        } else if (!obj.geometry.attributes.normal)
          obj.geometry.computeVertexNormals();
        obj.material = createSceneMaterial(
          obj.material,
          a,
          m.rendering,
          { part, clay, inactiveTexture },
          reveal,
          { value: 0 },
        );
        return { id: a.id, reveal, obj };
      }),
    ),
  );
  const clips = gltf.animations,
    controller = createActivationController(gltf.scene, clips, m.assets);
  const mix = new T.AnimationMixer(gltf.scene);
  return { r, scene, cam, canvas, parts, controller, mix, clips, clay };
}
const views = [await load(tier, $("after"))];
if (!["design", "solo"].includes(compare))
  views.push(await load(compare, $("before")));
const v = views[0],
  state = (window.__sceneState = { ready: false });
function pose(t) {
  elapsed = t;
  for (const view of views) view.mix.setTime(t);
  dirty = true;
}
function setClip(name) {
  mode = name;
  for (const view of views) {
    view.controller.reset();
    view.mix.stopAllAction();
    if (name) {
      const clip = view.clips.find((x) => x.name === name);
      if (clip) {
        view.mix
          .clipAction(clip)
          .setLoop(T.LoopOnce, 1)
          .play().clampWhenFinished = true;
        $("time").max = clip.duration;
      }
    } else {
      $("time").max = 14;
      if (!capture) view.controller.setActive(active);
    }
  }
  pose(0);
}
function update(next) {
  active = next;
  if (!capture) localStorage.setItem(key, JSON.stringify(active));
  for (const view of views) {
    for (const p of view.parts) p.reveal.value = Number(active.includes(p.id));
    if (!mode && !capture) view.controller.setActive(active);
  }
  state.active = active;
  state.reveal = v.parts.map((p) => [p.id, p.reveal.value]);
  $("count").textContent = active.length + " / " + ids.length;
  for (const b of $("list").children)
    b.setAttribute("aria-pressed", active.includes(b.dataset.id));
  dirty = true;
}
for (const a of config.assets) {
  const b = document.createElement("button");
  b.textContent = a.label || a.id;
  b.dataset.id = a.id;
  b.onclick = () =>
    update(
      active.includes(a.id)
        ? active.filter((x) => x !== a.id)
        : [...active, a.id],
    );
  $("list").append(b);
}
$("all").onclick = () => update(ids);
$("reset").onclick = () => {
  for (const view of views) view.controller.reset();
  update([]);
};
$("next").onclick = () => {
  const id = ids.find((x) => !active.includes(x));
  update(id ? [...active, id] : []);
};
$("home").onclick = () => {
  camera = structuredClone(home);
  dirty = true;
};
$("bg").oninput = () => (dirty = true);
for (const clip of v.clips) $("clip").add(new Option(clip.name, clip.name));
$("clip").onchange = () => setClip($("clip").value);
function play(on) {
  playing = on;
  $("play").textContent = on ? "暂停" : "播放";
}
$("play").onclick = () => play(!playing);
function scrub(t) {
  play(false);
  if (!mode) {
    const k = v.clips.find((x) => x.name.endsWith("__idle")) || v.clips[0];
    if (k) {
      $("clip").value = k.name;
      setClip(k.name);
    }
  }
  pose(Math.min(+$("time").max, Math.max(0, t)));
}
$("time").oninput = (e) => scrub(+e.target.value);
$("step").onclick = () => scrub(elapsed + 1 / 30);
$("prev").onclick = () => scrub(elapsed - 1 / 30);
for (const { canvas } of views) {
  let point;
  canvas.onpointerdown = (e) => {
    point = [e.clientX, e.clientY];
    canvas.setPointerCapture(e.pointerId);
  };
  canvas.onlostpointercapture = () => (point = null);
  canvas.onpointermove = (e) => {
    if (!point) return;
    camera.yaw -= (e.clientX - point[0]) * 0.01;
    camera.pitch = T.MathUtils.clamp(
      camera.pitch + (e.clientY - point[1]) * 0.01,
      -1.55,
      1.55,
    );
    point = [e.clientX, e.clientY];
    dirty = true;
  };
  canvas.onwheel = (e) => {
    e.preventDefault();
    const ratio = Math.exp(Math.sign(e.deltaY) * 0.08);
    camera.halfHeight *= ratio;
    camera.halfWidth *= ratio;
    dirty = true;
  };
  new ResizeObserver(() => (dirty = true)).observe(canvas);
}
$("clay").hidden = !v.clay;
const names = [
  "暗部",
  "中间色",
  "亮部",
  "灯光",
  "曝光",
  "对比度",
  "细节",
  "饱和度",
  "浮雕",
  "颗粒",
  "轮廓",
  "辉光",
];
for (const [k, value] of Object.entries(settings)) {
  const label = document.createElement("label"),
    input = document.createElement("input"),
    out = document.createElement("output");
  label.append(names.shift(), input, out);
  $("controls").append(label);
  input.type = clayRanges[k] ? "range" : "color";
  if (clayRanges[k]) {
    [input.min, input.max] = clayRanges[k];
    input.step = 0.01;
  }
  out.value = input.value = value;
  input.oninput = () => {
    out.value = input.value;
    settings[k] = clayRanges[k] ? +input.value : input.value;
    v.clay.update(settings);
    dirty = true;
  };
}
$("save").onclick = async () => {
  const res = await fetch("/preset", {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-Review": c.token },
    body: JSON.stringify({ settings, camera }),
  });
  $("saved").textContent = res.ok
    ? "已保存到 review-preset.json，下一次构建可复用"
    : "保存失败";
};
for (const [name, reason] of c.flags || []) {
  const b = document.createElement("button");
  b.textContent = name + " · " + reason;
  b.onclick = () => {
    const obj =
      v.scene.getObjectByName(name) ||
      v.scene.getObjectByName(name.split("__")[0]);
    if (!obj) return;
    const box = new T.Box3().setFromObject(obj);
    camera.target = box.getCenter(new T.Vector3()).toArray();
    camera.halfWidth = camera.halfHeight =
      box.getSize(new T.Vector3()).length() * 0.55;
    dirty = true;
  };
  $("flags").append(b);
}
$("qa").textContent = c.rows
  .map(
    (x) =>
      labels[x.tier] + " · 同镜头平均色差 " + (x.error?.toFixed(3) ?? "待测"),
  )
  .join("\n");
function draw() {
  for (const { canvas, r, cam, scene } of views) {
    const w = canvas.clientWidth,
      h = canvas.clientHeight,
      a = w / h,
      d = camera.distance;
    cam.near = Math.max(0.01, d - 20);
    cam.far = d + 50;
    cam.aspect = a;
    cam.fov =
      (2 *
        Math.atan(Math.max(camera.halfHeight, camera.halfWidth / a) / d) *
        180) /
      Math.PI;
    cam.updateProjectionMatrix();
    const center = new T.Vector3(...camera.target);
    cam.position
      .setFromSphericalCoords(d, Math.PI / 2 - camera.pitch, camera.yaw)
      .add(center);
    cam.lookAt(center);
    if (
      canvas.width !== Math.floor(w * r.getPixelRatio()) ||
      canvas.height !== Math.floor(h * r.getPixelRatio())
    )
      r.setSize(w, h, false);
    r.setClearColor($("bg").value);
    r.render(scene, cam);
  }
  const { calls, triangles } = v.r.info.render;
  state.renderInfo = { calls, triangles, clips: v.clips.length };
  $("stats").textContent =
    triangles.toLocaleString() +
    " 三角面　" +
    calls +
    " 次绘制　" +
    v.clips.length +
    " 段动画";
  $("clock").value = elapsed.toFixed(2) + " s";
  $("time").value = elapsed;
  dirty = false;
}
function tick(now) {
  const dt = Math.min(0.1, (now - previous) / 1000);
  previous = now;
  if (playing) {
    elapsed = (elapsed + dt) % +$("time").max;
    if (mode) pose(elapsed);
    else for (const view of views) view.controller.update(dt);
    dirty = true;
  }
  if (dirty) draw();
  requestAnimationFrame(tick);
}
update(active);
draw();
state.ready = true;
$("loading").hidden = true;
state.frame = (ids, t = 0) => {
  play(false);
  update(ids);
  pose(t);
  draw();
  return $("after").toDataURL();
};
state.clips = v.clips.map((x) => [x.name, x.duration]);
state.select = setClip;
requestAnimationFrame(tick);
