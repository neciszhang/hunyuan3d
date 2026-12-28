import { parseArgs } from "node:util";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";
import { dirname, resolve } from "node:path";
import { readFileSync, existsSync } from "node:fs";
import { assert, prepareRequest } from "./request.js";
import { blenderBinary } from "./assets.js";
import { trace, metadata, digest } from "./provenance.js";
import { plan, latest, runBatch, select } from "./batch.js";
export const usage = `
  hunyuan3d provider capabilities
  hunyuan3d asset refs <versions.json> | asset trace <job.json> [--request <original.json>]
  hunyuan3d batch plan <batch.json>
  hunyuan3d batch run <batch.json> --out <stateDir> --approve <planSha256> --confirm-spend
  hunyuan3d asset analyze <file.glb>
  hunyuan3d asset reduce <source.glb> --out <new.glb> --target <triangles> [--weight 1.4] [--allow-seam-collapse]
  hunyuan3d asset transfer <pair.json> --out <newDir>
  hunyuan3d asset surface-audit <regions.json> --input <scene.blend> --out <report.json>
  hunyuan3d scene bake <scene.json> --out <dir> [--resume] [--blender <path>]
  hunyuan3d scene select <selection.json>
  hunyuan3d scene inspect <file.glb> | scene budget <budget.json>
  hunyuan3d scene compare <before.glb> <after.glb>
  hunyuan3d scene compare-images <before.png> <after.png>
  hunyuan3d scene audit <scene.manifest.json>
  hunyuan3d scene package <scene.manifest.json> --out <new.zip>
  hunyuan3d scene score <score.json> [--init]
  hunyuan3d scene preview <loopback-url> --out <new.png>
  hunyuan3d scene benchmark <loopback-url>
`;
const read = (p) => JSON.parse(readFileSync(p, "utf8"));
const tool = (name) =>
  fileURLToPath(new URL("../blender/" + name + ".py", import.meta.url));
function run(command, args) {
  const p = spawnSync(command, args, { stdio: "inherit" });
  if (p.error) throw p.error;
  assert(p.status === 0, "Tool failed: " + command);
}
async function browser(url, out) {
  const u = new URL(url);
  assert(
    ["localhost", "127.0.0.1", "[::1]"].includes(u.hostname) &&
      u.protocol === "http:" &&
      !u.username &&
      !u.password,
    "Local http preview only",
  );
  if (out) assert(!existsSync(out), "Output exists");
  const { chromium } = await import("playwright-core").catch(() => {
    throw Error("Install optional playwright-core and Chrome");
  });
  const b = await chromium.launch({ channel: "chrome", headless: true });
  try {
    const p = await b.newPage({
      viewport: { width: 390, height: 844 },
      deviceScaleFactor: 2,
    });
    const errors = [];
    p.on("pageerror", (e) => errors.push(e.name));
    await p.goto(url);
    await p.waitForFunction(() => window.__sceneState?.ready);
    const info = await p.evaluate(async () => {
      const s = window.__sceneState,
        t = [];
      for (let i = 0; i < 61; i++)
        t.push(await new Promise((r) => requestAnimationFrame(r)));
      const dt = t
        .slice(1)
        .map((x, i) => x - t[i])
        .sort((a, b) => a - b);
      return {
        active: s.active?.length,
        render: s.renderInfo,
        rafMedianMs: dt[30],
        rafP95Ms: dt[56],
        device: "desktop Chrome 390x844 @2x; RAF cadence, not phone GPU time",
      };
    });
    assert(!errors.length, "Page errors: " + errors.join(","));
    if (out) await p.screenshot({ path: out, type: "png" });
    return info;
  } finally {
    await b.close();
  }
}
export async function production([group, action, ...args]) {
  const name = group + " " + action;
  const commands = {
    "provider capabilities": "",
    "asset refs": "",
    "asset trace": "request",
    "batch plan": "",
    "batch run": "out approve confirm-spend",
    "asset analyze": "",
    "asset reduce": "target weight out allow-seam-collapse",
    "asset transfer": "out blender",
    "asset surface-audit": "input out blender",
    "scene select": "",
    "scene bake": "out resume blender",
    "scene inspect": "",
    "scene compare": "",
    "scene compare-images": "",
    "scene budget": "",
    "scene score": "init",
    "scene package": "out",
    "scene audit": "",
    "scene preview": "out",
    "scene benchmark": "",
  };
  if (!Object.hasOwn(commands, name)) return false;
  const keys = commands[name].split(" ").filter(Boolean);
  const { values: v, positionals: p } = parseArgs({
    args,
    allowPositionals: true,
    options: Object.fromEntries(
      keys.map((k) => [
        k,
        {
          type: [
            "resume",
            "init",
            "confirm-spend",
            "allow-seam-collapse",
          ].includes(k)
            ? "boolean"
            : "string",
        },
      ]),
    ),
  });
  assert(
    p.length ===
      (group === "provider"
        ? 0
        : ["compare", "compare-images"].includes(action)
          ? 2
          : 1),
    "Wrong argument count",
  );
  if (keys.includes("out")) assert(v.out, "--out required");
  const [f, g] = p;
  async function execute() {
    if (group === "provider")
      return {
        source:
          "local validation rules only; no remote version or billing claim",
        nativePro: ["3.0", "3.1", "3.6 (experimental Normal)"],
        hub: ["hy-3d-3.6", "hy-3d-3.6-flash"],
        fallback: false,
      };
    if (action === "select") return select(f);
    if (action === "trace") {
      const state = read(f);
      if (!v.request) return trace(state);
      assert(
        state.provider === "tencent-cloud-ai3d-sdk" && state.kind === "pro",
        "Original request matching requires native Pro state",
      );
      const { body } = prepareRequest("pro", resolve(v.request));
      assert(
        digest(JSON.stringify(body)) === state.requestSha256,
        "Original request hash mismatch",
      );
      return {
        ...trace({ ...metadata(body), ...state }),
        requestVerified: true,
      };
    }
    if (action === "refs") return latest(f);
    if (action === "plan") return plan(f);
    if (action === "run") {
      assert(
        v["confirm-spend"] && v.approve,
        "Explicit plan and spend confirmation required",
      );
      return runBatch(f, v.out, v.approve);
    }
    if (["preview", "benchmark"].includes(action)) return browser(f, v.out);
    if (["audit", "package", "score"].includes(action)) {
      run("python3", [
        "-B",
        tool(
          {
            audit: "validate_delivery",
            package: "package_scene",
            score: "visual_score",
          }[action],
        ),
        f,
        ...(v.out ? [v.out] : v.init ? ["--init"] : []),
      ]);
      return;
    }
    if (["transfer", "surface-audit", "bake"].includes(action)) {
      const q = read(f),
        input =
          action === "surface-audit"
            ? resolve(v.input)
            : resolve(dirname(f), q.input);
      const variants = action === "bake" ? q.variants : ["single"];
      assert(
        Array.isArray(variants) &&
          variants.length &&
          new Set(variants).size === variants.length,
        "Unique variants required",
      );
      if (action === "bake")
        assert(
          variants.every((x) => ["color", "clay"].includes(x)),
          "Use color or clay",
        );
      assert(existsSync(input) && input.endsWith(".blend"), "Missing .blend");
      for (const mode of variants)
        run(blenderBinary(v.blender), [
          "--factory-startup",
          "-b",
          "-Y",
          input,
          "--python-exit-code",
          "1",
          "-P",
          tool(
            {
              transfer: "bake_detail",
              "surface-audit": "surface_audit",
              bake: "scene_bake",
            }[action],
          ),
          "--",
          resolve(f),
          resolve(v.out),
          ...(action === "bake" ? [mode, v.resume ? "yes" : "no"] : []),
        ]);
      return;
    }
    const scene = await import("./scene.js");
    if (action === "budget") return scene.budget(read(f));
    if (action === "compare") return scene.compare(f, g);
    if (action === "compare-images") return scene.imageCompare(f, g);
    if (action === "reduce")
      return scene.reduce(
        f,
        v.out,
        Number(v.target),
        Number(v.weight ?? 1.4),
        v["allow-seam-collapse"],
      );
    return scene.analyze(f);
  }
  const result = await execute();
  if (result !== undefined) console.log(JSON.stringify(result, null, 2));
  return true;
}
