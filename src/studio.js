import { creditCommand, credits } from "./credits.js";
import { parseArgs } from "node:util";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { dirname, resolve, relative, join } from "node:path";
import {
  existsSync,
  readFileSync,
  writeFileSync,
  realpathSync,
  mkdirSync,
  renameSync,
  copyFileSync,
  mkdtempSync,
  readdirSync,
} from "node:fs";
import { randomUUID } from "node:crypto";
import sharp from "sharp";
import { digest } from "./provenance.js";
import { assert } from "./request.js";
import { plan as batchPlan, latest } from "./batch.js";
import { snapshot, variant, rank, regressions } from "./studio-optimize.js";
import { inspectMotion, difference } from "./studio-qa.js";
import { serve, checkWeb } from "./studio-review.js";
import { blenderBinary } from "./assets.js";
import { validateBytes } from "gltf-validator";
import { analyze, budget } from "./scene.js";

const actions = [
  "credits",
  "plan",
  "lock",
  "build",
  "revise",
  "resume",
  "review",
  "optimize",
  "capabilities",
];
export const studioUsage = `
  hunyuan3d scene credits <dir|state.json>... [--session current] [--since ISO] [--until ISO] [--details] [--out new.json]
  hunyuan3d scene capabilities
  hunyuan3d scene plan <project.json>
  hunyuan3d scene lock <scene.manifest.json> --out <new-lock.json>
  hunyuan3d scene build <project.json> --out <new-dir> [--recipe <trusted.mjs>]
  hunyuan3d scene revise <project.json> --out <new-dir> [--recipe <trusted.mjs>]
  hunyuan3d scene resume <project.json> --out <dir> [--recipe <trusted.mjs>]
  hunyuan3d scene optimize <project.json|scene.manifest.json> --profile mobile --target-size 4MB --out <new-dir>
  hunyuan3d scene review <dir> [--port <port>]`;
const base = fileURLToPath(new URL("../", import.meta.url));
const read = (f) => JSON.parse(readFileSync(f, "utf8"));
const hash = (f) => digest(readFileSync(f));
const sign = (x) => digest(JSON.stringify(x));
function save(file, data) {
  const tmp = file + "." + randomUUID();
  writeFileSync(tmp, JSON.stringify(data, null, 2) + "\n", { flag: "wx" });
  renameSync(tmp, file);
}
const manifest = (dir) => join(dir, "scene.manifest.json");
function run(cmd, args, opts = {}) {
  const r = spawnSync(cmd, args, { encoding: "utf8", maxBuffer: 8e6, ...opts });
  if (r.status !== 0)
    throw (
      r.error ??
      Error(
        [r.stderr, r.stdout].filter(Boolean).join("\n").slice(-1800) ||
          "Stage failed: " + cmd,
      )
    );
  return r.stdout;
}
function python(name, ...args) {
  return JSON.parse(
    run("python3", ["-B", join(base, "blender", name + ".py"), ...args]),
  );
}
const audit = (f) => python("validate_delivery", f);
const model = (f, m = read(f)) =>
  resolve(dirname(f), decodeURIComponent(m.model.url.split("?")[0]));
function resources(m) {
  const urls = m.assets.flatMap((a) => [
    a.thumbnail,
    ...(m.rendering.inactiveAppearance === "clay-shader"
      ? []
      : a.parts.map((p) => p.inactiveTexture)),
  ]);
  if (m.environment?.atlas) urls.push(m.environment.atlas);
  return [...new Set(urls.map((x) => decodeURIComponent(x.split("?")[0])))];
}
function copyResources(from, dir, m) {
  for (const key of resources(m)) {
    const to = resolve(dir, key);
    assert(!relative(dir, to).startsWith(".."), "Bad resource path");
    mkdirSync(dirname(to), { recursive: true });
    copyFileSync(resolve(dirname(from), key), to);
  }
}
function tree(dir) {
  return Object.fromEntries(
    readdirSync(dir, { recursive: true, withFileTypes: true })
      .filter((x) => x.isFile())
      .map((x) => join(x.parentPath ?? x.path, x.name))
      .sort()
      .map((f) => [relative(dir, f), hash(f)]),
  );
}
export async function freeze(f) {
  audit(f);
  const m = read(f);
  return {
    schema: 1,
    sceneId: m.sceneId,
    sha256: m.model.sha256,
    manifest: hash(f),
    resources: Object.fromEntries(
      resources(m).map((k) => [k, hash(resolve(dirname(f), k))]),
    ),
    snapshot: await snapshot(model(f), m),
  };
}
export async function references(file, min = 3) {
  const v = read(file),
    { revision } = latest(file),
    item = v.versions.find((x) => x.revision === revision);
  const keys = Object.keys(item.views);
  assert(
    Number.isInteger(min) &&
      min >= 2 &&
      keys.length >= min &&
      keys.includes("front"),
    "Insufficient distinct views",
  );
  const refs = {},
    seen = new Set();
  for (const key of keys) {
    const row = item.views[key];
    assert(
      [
        "front",
        "back",
        "left",
        "right",
        "top",
        "bottom",
        "left_front",
        "right_front",
      ].includes(key),
      "Unknown angle " + key,
    );
    assert(
      row.angle === key &&
        row.verified === true &&
        ["design", "supplement", "model-render"].includes(row.origin),
      "Unverified angle or source: " + key,
    );
    assert(
      row.origin !== "model-render" || row.approvedReuse === true,
      "Unapproved model render",
    );
    const f = resolve(dirname(file), row.file);
    assert(hash(f) === row.sha256, "Changed reference " + key);
    const img = sharp(f),
      meta = await img.metadata();
    assert(
      meta.width === meta.height &&
        ["png", "jpeg", "webp"].includes(meta.format),
      "Expected square reference " + key,
    );
    const raw = await img
      .rotate()
      .resize(128, 128)
      .ensureAlpha()
      .raw()
      .toBuffer();
    assert(!seen.has(digest(raw)), "Duplicate decoded view");
    seen.add(digest(raw));
    refs[key] = row.sha256;
  }
  return { revision, refs };
}
export function route(p) {
  const jobs = [
    "reference",
    "asset",
    "composition",
    "lighting",
    "animation",
    "optimization",
    "review",
  ];
  const scope = Object.values(p.allow ?? {}).flat();
  if (!p.lock || !scope.length) return jobs;
  const needed = new Set(["optimization", "review"]);
  for (const x of scope) {
    const map = {
      mesh: jobs,
      parts: jobs,
      texture: ["asset", "lighting"],
      material: ["asset", "lighting"],
      motion: ["animation"],
      camera: ["composition"],
      rendering: ["lighting"],
    };
    assert(Object.hasOwn(map, x), "Unknown edit field " + x);
    map[x].forEach((n) => needed.add(n));
  }
  return jobs.filter((x) => needed.has(x));
}
async function plan(p, dir, recipe) {
  const input = {};
  assert(
    p.source || p.batch || p.references,
    "Missing project source, references or batch",
  );
  assert(!p.allow || p.lock, "Edit scope requires a baseline lock");
  for (const key of [
    "reference",
    "preset",
    "baseline",
    "lock",
    "shaderTemplate",
    "batch",
  ]) {
    if (p[key]) input[key] = hash(resolve(dir, p[key]));
  }
  for (const path of p.inputs ?? [])
    input["file:" + path] = hash(resolve(dir, path));
  if (recipe) input.recipe = hash(recipe);
  if (p.surfaces) {
    input.regions = hash(resolve(dir, p.surfaces.regions));
    if (!recipe) input.blend = hash(resolve(dir, p.surfaces.blend));
  }
  const refs = {};
  for (const [id, path] of Object.entries(p.references ?? {}))
    refs[id] = await references(resolve(dir, path), p.minViews ?? 3);
  const batch = p.batch ? batchPlan(resolve(dir, p.batch)) : null;
  if (batch)
    for (const job of batch.jobs) {
      const r = refs[job.id]?.refs;
      assert(
        r &&
          Object.keys(r).length === Object.keys(job.refs).length &&
          Object.entries(r).every(([k, v]) => job.refs[k]?.sha256 === v),
        "Reference approval missing or incomplete for " + job.id,
      );
    }
  if (p.lock) {
    assert(p.baseline, "Locked project needs baseline");
    const locked = read(resolve(dir, p.lock));
    assert(
      sign(await freeze(resolve(dir, p.baseline))) === sign(locked),
      "Baseline differs from lock",
    );
    for (const id of Object.keys(p.allow ?? {}))
      assert(
        id === "scene" || Object.hasOwn(locked.snapshot.assets, id),
        "Unknown edit scope " + id,
      );
  }
  if (p.baseline)
    input.baselinePackage = sign(await freeze(resolve(dir, p.baseline)));
  if (p.source && !recipe) {
    const f = resolve(dir, p.source);
    input.source = sign(await freeze(f));
  }
  return {
    schema: 1,
    cliVersion: read(join(base, "package.json")).version,
    project: sign(p),
    inputs: input,
    route: route(p),
    budget: p.budget ? budget(p.budget) : null,
    refs,
    batch,
    paidSubmissions: 0,
    recipe: !!recipe,
  };
}
function setup(dir, source, p) {
  const m = read(source);
  assert(m.rendering.profile === "baked-unlit", "Review requires baked-unlit");
  if (p.shaderTemplate) {
    const t = read(resolve(dir, p.shaderTemplate));
    assert(
      t.sceneId === m.sceneId &&
        t.rendering.inactiveAppearance === "clay-shader",
      "Expected matched shader template",
    );
    m.rendering.inactiveAppearance = "clay-shader";
    m.rendering.clayShader = t.rendering.clayShader ?? {};
    const tags = new Map(
      t.assets.flatMap((a) => a.parts.map((x) => [x.node, x])),
    );
    for (const part of m.assets.flatMap((a) => a.parts)) {
      const x = tags.get(part.node);
      assert(
        x?.material === part.material,
        "Shader template mismatch " + part.node,
      );
      delete part.inactiveTexture;
      for (const k of ["clayFabric", "clayEmitter"])
        if (x[k] != null) part[k] = x[k];
    }
  }
  if (p.preset) {
    assert(
      m.rendering.inactiveAppearance === "clay-shader",
      "Preset requires clay shader",
    );
    const preset = read(resolve(dir, p.preset));
    m.rendering.clayShader ??= {};
    m.rendering.clayShader.settings = preset.settings ?? preset;
    if (preset.camera) m.reviewCamera = preset.camera;
  }
  return m;
}
async function execute(action, file, p, out, recipe) {
  const dir = dirname(file),
    stateFile = join(out, "state.json");
  const pre = await plan(p, dir, recipe);
  if (action === "plan") return pre;
  assert(
    p.source,
    "Supply a local runtime source. Paid jobs are handled separately.",
  );
  if (recipe && p.baseline)
    assert(
      resolve(dir, p.baseline) !== resolve(dir, p.source),
      "Recipe may not write to baseline",
    );
  if (action === "revise")
    assert(
      p.lock && Object.keys(p.allow ?? {}).length,
      "Revision needs a lock and edit scope",
    );
  let state;
  if (action === "resume") {
    state = read(stateFile);
    assert(state.key === sign(pre), "Inputs changed. Start a new build.");
    if (state.complete) {
      if (recipe)
        assert(
          state.authoring === sign(await freeze(resolve(dir, p.source))),
          "Authoring output changed",
        );
      assert(
        sign(tree(join(out, "runtime"))) === state.releaseHash &&
          hash(join(out, "delivery.zip")) === state.zipHash &&
          hash(join(out, "review.json")) === state.reviewHash,
        "Delivery changed after validation",
      );
      for (const [k, v] of Object.entries(state.cache))
        assert(
          sign(tree(join(out, k))) === v.hash,
          "Cached tier changed: " + k,
        );
      return { ...state.summary, resumed: true };
    }
  } else {
    assert(!existsSync(out), "Use a fresh output directory");
    mkdirSync(out, { recursive: true });
    state = { key: sign(pre), plan: pre, cache: {} };
    save(stateFile, state);
  }
  const source = resolve(dir, p.source);
  if (recipe && !state.authoring) {
    run(process.execPath, [recipe, file, out], {
      cwd: dir,
      stdio: "inherit",
      env: { ...process.env, SCENE_ROUTE: pre.route.join(",") },
    });
    state.authoring = sign(await freeze(source));
    save(stateFile, state);
  }
  if (recipe)
    assert(
      state.authoring === sign(await freeze(source)),
      "Authoring output changed",
    );
  audit(source);
  const m = setup(dir, source, p),
    modelFile = model(source),
    policy = p.optimization ?? {};
  const snap = await snapshot(modelFile, m);
  const lock = p.lock ? read(resolve(dir, p.lock)) : null;
  if (lock) {
    assert(lock.sceneId === m.sceneId, "Scene mismatch");
    const errors = regressions(lock.snapshot, snap, p.allow);
    assert(!errors.length, "Locked change: " + errors.join(", "));
  }
  const info = {
    design: !!p.reference,
    baseline: !!p.baseline,
    selected: "original",
    rows: [],
    flags: [],
  };
  if (p.reference)
    await sharp(resolve(dir, p.reference))
      .png()
      .toFile(join(out, "reference.png"));
  if (p.baseline && !existsSync(join(out, "baseline"))) {
    const f = resolve(dir, p.baseline),
      b = read(f),
      d = join(out, "baseline");
    audit(f);
    mkdirSync(d);
    copyResources(f, d, b);
    copyFileSync(model(f), join(d, "scene.glb"));
    b.model.url = "scene.glb";
    save(manifest(d), b);
  }
  const qa = await inspectMotion(modelFile);
  const feedback = p.feedback ?? [];
  assert(
    Array.isArray(feedback) &&
      feedback.every(
        (x) =>
          x.issue === "texture-detail" &&
          m.assets.some((a) => a.id === x.asset) &&
          typeof x.note === "string" &&
          x.note.trim(),
      ),
    "Invalid local feedback",
  );
  if (feedback.length) {
    assert(
      !lock,
      "For texture feedback use the uncompressed source and a new candidate run",
    );
    policy.protectAssets = [
      ...new Set([
        ...(policy.protectAssets ?? []),
        ...feedback.map((x) => x.asset),
      ]),
    ];
    qa.feedback = feedback;
    for (const id of policy.protectAssets)
      qa.flags.push([id, "protected-detail"]);
  }
  if (p.surfaces) {
    const spec = resolve(dir, p.surfaces.regions),
      blend = resolve(dir, p.surfaces.blend);
    const report = join(out, "surfaces-" + randomUUID() + ".json");
    run(blenderBinary(), [
      "-b",
      "-Y",
      blend,
      "--python-exit-code",
      "1",
      "-P",
      join(base, "blender/surface_audit.py"),
      "--",
      spec,
      report,
    ]);
    qa.surfaces = read(report).checks;
    for (const q of read(spec).checks) {
      const data = qa.surfaces[q.name];
      const hits =
        q.type === "contact" ? Math.max(...Object.values(data)) : data.failed;
      if (hits > (q.allowedHits ?? 0)) {
        qa.flags.push([q.mesh, q.type, hits]);
        assert(!p.surfaces.strict, "Surface gate failed: " + q.name);
      }
    }
  }
  if (p.references) {
    const tiles = [],
      labels = [];
    for (const [id, path] of Object.entries(p.references)) {
      const r = read(resolve(dir, path));
      const v = r.versions.find((x) => x.revision === pre.refs[id].revision);
      for (const k of Object.keys(v.views)) {
        const file = resolve(dirname(resolve(dir, path)), v.views[k].file);
        const i = tiles.length;
        tiles.push({
          input: await sharp(file)
            .resize(240, 240, { fit: "contain" })
            .png()
            .toBuffer(),
          left: (i % 4) * 240,
          top: Math.floor(i / 4) * 240,
        });
        labels.push([id, k, v.views[k].origin]);
      }
    }
    if (tiles.length) {
      await sharp({
        create: {
          width: 960,
          height: 240 * Math.ceil(tiles.length / 4),
          channels: 3,
          background: "#fff",
        },
      })
        .composite(tiles)
        .png()
        .toFile(join(out, "references.png"));
      save(join(out, "reference-order.json"), labels);
    }
  }
  info.flags = qa.flags;
  const changes = Object.fromEntries(m.assets.map((a) => [a.id, ["texture"]]));
  async function make(tier, settings) {
    const folder = join(out, tier);
    if (state.cache[tier]) {
      assert(
        sign(tree(folder)) === state.cache[tier].hash,
        "Cached tier changed: " + tier,
      );
      info.rows.push(state.cache[tier].row);
      return;
    }
    const temp = mkdtempSync(join(out, ".stage-")),
      to = join(temp, "scene.glb");
    const textures = await variant(modelFile, to, tier, settings);
    const doc = structuredClone(m);
    doc.model.sha256 = hash(to);
    doc.model.url = "scene.glb?v=" + doc.model.sha256.slice(0, 16);
    copyResources(source, temp, doc);
    save(manifest(temp), doc);
    audit(manifest(temp));
    const diff = regressions(snap, await snapshot(to, doc), changes);
    assert(!diff.length, "Unexpected optimization change " + diff.join(","));
    const a = await analyze(to);
    const row = {
      tier,
      valid: true,
      bytes: a.bytes,
      sha256: a.sha256,
      triangles: a.triangles,
      clips: a.clips.length,
      textureBytes: a.images.reduce((sum, x) => sum + x.bytes, 0),
      rgba8MipMiB: a.rgba8MipMiB,
    };
    save(join(out, tier + "-textures.json"), textures);
    renameSync(temp, folder);
    state.cache[tier] = { row: { ...row }, hash: sign(tree(folder)) };
    save(stateFile, state);
    info.rows.push(row);
  }
  const tiers = ["original", "balanced", "compact"];
  if (p.lock) tiers.splice(1);
  for (const tier of tiers) await make(tier, policy);
  const config = join(out, "review.json");
  save(config, info);
  const measurements = await checkWeb(out, tiers);
  for (const row of info.rows) Object.assign(row, measurements[row.tier]);
  // A single conservative repair, always from source. Keep alpha and avoid JPEG generations.
  const fails = (row) =>
    row.error > (policy.maxError ?? 2) ||
    row.worstTile > (policy.maxLocalError ?? 10);
  if (tiers.length > 1 && info.rows.slice(1).some(fails)) {
    await make("repair", {
      ...policy,
      quality: Math.max(94, policy.quality ?? 87),
      reencode: false,
      size: 768,
      limits: {},
    });
    save(config, info);
    Object.assign(info.rows.at(-1), (await checkWeb(out, ["repair"])).repair);
  }
  const preferred = ["original", "repair", "balanced", "compact"]
    .map((k) => info.rows.find((r) => r.tier === k))
    .filter(Boolean);
  const winner = rank(preferred, policy);
  info.selected = winner.tier;
  save(config, info);
  const web = (await checkWeb(out, [winner.tier], { collect: true }))[
    winner.tier
  ];
  const chosen = join(out, winner.tier),
    f = manifest(chosen);
  if (p.reference)
    info.designDifference = await difference(
      join(out, "reference.png"),
      join(out, winner.tier + "-color.png"),
    );
  const result = audit(f);
  if (lock) {
    const copy = await freeze(f);
    for (const [key, value] of Object.entries(lock.resources)) {
      if (key.startsWith("thumbnails/"))
        assert(
          copy.resources[key] === value,
          "Locked thumbnail changed: " + key,
        );
      else if (!p.allow.scene?.includes("rendering"))
        assert(
          copy.resources[key] === value,
          "Locked resource changed: " + key,
        );
    }
  }
  const validation = await validateBytes(
    new Uint8Array(readFileSync(model(f))),
    { maxIssues: 100 },
  );
  save(join(out, "gltf-validation.json"), validation.issues);
  assert(!validation.issues.numErrors, "Invalid GLB, see gltf-validation.json");
  const staging = mkdtempSync(join(out, ".verify-")),
    zip = join(staging, "delivery.zip");
  python("package_scene", f, zip);
  const unpack = join(staging, "runtime");
  run("python3", ["-B", "-m", "zipfile", "-e", zip, unpack]);
  audit(manifest(unpack));
  assert(sign(tree(unpack)) === sign(tree(chosen)), "ZIP round trip mismatch");
  if (lock)
    assert(
      !regressions(
        lock.snapshot,
        await snapshot(model(manifest(unpack)), read(manifest(unpack))),
        p.allow,
      ).length,
      "Locked delivery changed",
    );
  const summary = {
    out,
    ...winner,
    bytes: info.rows.find((x) => x.tier === winner.tier).bytes,
    assets: result.assets,
    triangles: result.placed_triangles,
    clips: result.clips.length,
    web,
    flags: qa.flags,
    visualApproval: "pending",
    paidSubmissions: 0,
  };
  const score = join(out, "visual-score.json");
  if (!existsSync(score)) {
    const criteria = Object.fromEntries(
      Object.entries({
        composition: 25,
        geometry: 20,
        material: 15,
        lighting: 20,
        motion: 10,
        style: 10,
      }).map(([id, weight]) => [
        id,
        { weight, rating: null, evidence: [], note: "" },
      ]),
    );
    save(score, { goal: 90, blockers: null, criteria });
  }
  save(config, info);
  save(join(out, "qa.json"), {
    ...qa,
    ...summary,
    motion: qa.clips,
    variants: info.rows,
    designDifference: info.designDifference,
  });
  if (!existsSync(join(out, "runtime")))
    renameSync(unpack, join(out, "runtime"));
  assert(
    sign(tree(join(out, "runtime"))) === sign(tree(chosen)),
    "Existing runtime differs",
  );
  renameSync(zip, join(out, "delivery.zip"));
  Object.assign(state, {
    complete: true,
    summary,
    releaseHash: sign(tree(join(out, "runtime"))),
    zipHash: hash(join(out, "delivery.zip")),
    reviewHash: hash(config),
  });
  save(stateFile, state);
  return summary;
}
export async function studio(action, args) {
  if (action === "credits") return creditCommand(args);
  assert(actions.includes(action), "Unknown scene studio action");
  const { positionals, values } = parseArgs({
    args,
    allowPositionals: true,
    options: Object.fromEntries(
      ["out", "port", "profile", "target-size", "recipe"].map((k) => [
        k,
        { type: "string" },
      ]),
    ),
  });
  const allowed = {
    capabilities: [],
    review: ["port"],
    lock: ["out"],
    optimize: ["out", "profile", "target-size"],
    plan: ["recipe"],
  }[action] ?? ["out", "recipe"];
  assert(
    Object.keys(values).every((k) => allowed.includes(k)),
    "Unsupported option for " + action,
  );
  if (action === "capabilities") {
    assert(!positionals.length, "Unexpected arguments");
    return {
      version: read(join(base, "package.json")).version,
      actions,
      features: [
        "clay-shader",
        "legacy-clay",
        "rgba-lossless",
        "motion",
        "lighting",
        "collection",
        "locked-revision",
        "review-v1",
        "credits-v1",
      ],
      browser: !!(await import("playwright-core").catch(() => null)),
    };
  }
  assert(positionals.length === 1, "Provide one project or review directory");
  const file = realpathSync(positionals[0]);
  if (action === "review") {
    const port = Number(values.port ?? 0);
    assert(Number.isInteger(port) && port >= 0 && port < 65536, "Bad port");
    const host = await serve(file, port);
    return { url: host.url };
  }
  if (action !== "plan") assert(values.out, "--out required");
  const out = resolve(values.out ?? ".");
  if (action === "lock") {
    const frozen = await freeze(file);
    writeFileSync(out, JSON.stringify(frozen, null, 2), { flag: "wx" });
    return { out, sha256: frozen.sha256 };
  }
  let p = read(file);
  if (p.profile === "collectible-scene-v1") p = { source: file };
  p.optimization ??= {};
  if (values.profile)
    assert(values.profile === "mobile", "Only mobile profile available");
  if (values["target-size"]) {
    const match = /^(\d+(?:\.\d+)?)MB$/i.exec(values["target-size"]);
    assert(match && Number(match[1]) > 0, "Expected positive MB e.g. 4MB");
    p.optimization.targetBytes = Math.round(+match[1] * 1e6);
  }
  let consumption;
  if (p.creditSources !== undefined) {
    assert(
      Array.isArray(p.creditSources) &&
        p.creditSources.length &&
        p.creditSources.every((x) => typeof x === "string" && x.trim()),
      "creditSources requires local job state paths",
    );
    consumption = credits(
      p.creditSources.map((x) => resolve(dirname(file), x)),
    );
  }
  const report = await execute(
    action,
    file,
    p,
    out,
    values.recipe ? realpathSync(values.recipe) : null,
  );
  if (consumption) {
    if (action !== "plan") save(join(out, "credits.json"), consumption);
    return { ...report, consumption };
  }
  return report;
}
export const isStudio = (action) => actions.includes(action);
