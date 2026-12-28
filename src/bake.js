import { createHash } from "node:crypto";
import {
  readFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  openSync,
  closeSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { dirname, resolve, join, extname } from "node:path";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";
import { assert } from "./request.js";
import { atomicJSON } from "./io.js";
import { blenderBinary } from "./assets.js";
const digest = (file) =>
  createHash("sha256").update(readFileSync(file)).digest("hex");
export function prepareBake(requestPath) {
  const file = resolve(requestPath),
    q = JSON.parse(readFileSync(file, "utf8"));
  assert(
    q && typeof q === "object" && !Array.isArray(q),
    "request must be an object",
  );
  for (const key of Object.keys(q))
    assert(
      [
        "input",
        "objects",
        "resolution",
        "samples",
        "margin",
        "recipe",
        "device",
      ].includes(key),
      `unknown bake field: ${key}`,
    );
  assert(typeof q.input === "string", "input .blend is required");
  const input = resolve(dirname(file), q.input);
  assert(
    existsSync(input) && extname(input).toLowerCase() === ".blend",
    "input must be an existing .blend",
  );
  assert(
    Array.isArray(q.objects) &&
      q.objects.length > 0 &&
      q.objects.every((x) => typeof x === "string" && x.trim()) &&
      new Set(q.objects).size === q.objects.length,
    "objects must be unique, exact Blender mesh names",
  );
  const resolution = q.resolution ?? 1024,
    samples = q.samples ?? 128,
    margin = q.margin ?? 16,
    recipe = q.recipe ?? "diffuse-emission",
    device = q.device ?? "CPU";
  assert(
    Number.isInteger(resolution) && resolution >= 16 && resolution <= 1024,
    "resolution must be 16..1024",
  );
  assert(
    Number.isInteger(samples) && samples >= 1 && samples <= 4096,
    "samples must be 1..4096",
  );
  assert(
    Number.isInteger(margin) && margin >= 0 && margin < resolution / 2,
    "margin must be nonnegative and smaller than half the resolution",
  );
  assert(
    ["diffuse-emission", "combined", "albedo"].includes(recipe),
    "recipe must be diffuse-emission, combined or albedo",
  );
  assert(
    ["CPU", "METAL", "CUDA", "OPTIX", "HIP", "ONEAPI"].includes(device),
    "unsupported device",
  );
  const config = {
    schema: "hunyuan-bake.v1",
    implementationSha256: digest(
      fileURLToPath(new URL("../blender/bake.py", import.meta.url)),
    ),
    input,
    sourceSha256: digest(input),
    objects: q.objects,
    resolution,
    samples,
    margin,
    recipe,
    device,
  };
  return {
    ...config,
    fingerprint: createHash("sha256")
      .update(JSON.stringify(config))
      .digest("hex"),
  };
}
export function bakeAsset({ request, out, resume = false, blender }) {
  const config = prepareBake(request),
    target = resolve(out),
    state = join(target, "bake-request.json");
  mkdirSync(target, { recursive: true });
  const script = fileURLToPath(new URL("../blender/bake.py", import.meta.url));
  const lock = join(target, ".bake.lock");
  let fd;
  try {
    fd = openSync(lock, "wx");
  } catch (e) {
    throw Error(
      `Bake directory is locked or unwritable: ${lock}. Verify no baker is running before removing a stale lock.`,
    );
  }
  try {
    writeFileSync(fd, String(process.pid));
    if (readdirSync(target).filter((name) => name !== ".bake.lock").length) {
      assert(
        resume && existsSync(state),
        "use a new output directory, or --resume for a matching bake",
      );
      assert(
        JSON.parse(readFileSync(state, "utf8")).fingerprint ===
          config.fingerprint,
        "source or bake settings changed; use a new output directory",
      );
    } else {
      atomicJSON(state, config);
    }
    const r = spawnSync(
      blenderBinary(blender),
      [
        "-b",
        "--disable-autoexec",
        "--python-exit-code",
        "2",
        "--python",
        script,
        "--",
        state,
        target,
      ],
      { stdio: "inherit" },
    );
    assert(
      !r.error && r.status === 0,
      `Blender bake failed (${r.error?.message ?? r.status}); completed maps can be resumed`,
    );
    const report = JSON.parse(
      readFileSync(join(target, "bake-report.json"), "utf8"),
    );
    assert(
      report.status === "complete" && report.fingerprint === config.fingerprint,
      "bake report incomplete",
    );
    return report;
  } finally {
    closeSync(fd);
    unlinkSync(lock);
  }
}
