import { createServer } from "node:http";
import { randomUUID } from "node:crypto";
import { resolve, dirname, extname, sep } from "node:path";
import { realpathSync, readFileSync, writeFileSync, renameSync } from "node:fs";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { assert } from "./request.js";
import { difference } from "./studio-qa.js";
import { sanitizeClay } from "../review/clayShader.js";

const root = fileURLToPath(new URL("../review/", import.meta.url));
const three = dirname(dirname(createRequire(import.meta.url).resolve("three")));
const types = {
  ".js": "text/javascript",
  ".json": "application/json",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".webp": "image/webp",
  ".glb": "model/gltf-binary",
  ".html": "text/html;charset=utf-8",
};
const modules = [
  "build/three.module.js",
  "examples/jsm/loaders/GLTFLoader.js",
  "examples/jsm/utils/BufferGeometryUtils.js",
  "examples/jsm/libs/meshopt_decoder.module.js",
];
export async function serve(dir, port = 0) {
  const info = JSON.parse(readFileSync(resolve(dir, "review.json")));
  const token = randomUUID();
  let origin;
  const server = createServer(async (req, res) => {
    try {
      const url = new URL(req.url, origin);
      assert(
        req.headers.host === origin.slice(7) && url.origin === origin,
        "Local only",
      );
      const path = decodeURIComponent(url.pathname.slice(1));
      res.setHeader("Cache-Control", "no-store");
      res.setHeader("X-Content-Type-Options", "nosniff");
      if (req.method === "POST" && path === "preset") {
        assert(
          req.headers.origin === origin && req.headers["x-review"] === token,
          "Invalid request",
        );
        let body = "";
        for await (const chunk of req) {
          body += chunk;
          assert(body.length < 4096, "Preset too large");
        }
        const { settings, camera } = JSON.parse(body);
        assert(
          camera.target?.length === 3 &&
            camera.target.every(Number.isFinite) &&
            [camera.yaw, camera.pitch].every(Number.isFinite) &&
            [camera.halfHeight, camera.halfWidth, camera.distance].every(
              (x) => Number.isFinite(x) && x > 0,
            ),
          "Invalid camera",
        );
        const temp = resolve(dir, token + ".tmp");
        writeFileSync(
          temp,
          JSON.stringify({ settings: sanitizeClay(settings), camera }, null, 2),
          { flag: "wx" },
        );
        renameSync(temp, resolve(dir, "review-preset.json"));
        return res.end("OK");
      }
      assert(req.method === "GET", "GET only");
      if (path === "config.json") {
        res.setHeader("Content-Type", types[".json"]);
        return res.end(JSON.stringify({ ...info, token }));
      }
      const [k, ...parts] = path.split("/");
      let base, file;
      if (
        !path ||
        [
          "viewer.js",
          "materials.js",
          "clayShader.js",
          "sceneColorGrade.js",
          "activation.js",
        ].includes(path)
      ) {
        base = root;
        file = path || "index.html";
      } else if (k === "three" && modules.includes(parts.join("/"))) {
        base = three;
        file = parts.join("/");
      } else if (path === "reference.png" && info.design) {
        base = dir;
        file = path;
      } else {
        assert(
          ["original", "balanced", "compact", "repair", "baseline"].includes(k),
          "Unknown tier",
        );
        base = resolve(dir, k);
        file = parts.join("/");
        assert(
          /^(scene\.manifest\.json|scene\.glb|(?:thumbnails|textures\/clay)\/[a-zA-Z0-9_.-]+\.(png|jpg|webp))$/.test(
            file,
          ),
          "Unknown resource",
        );
      }
      const f = realpathSync(resolve(base, file));
      assert(f.startsWith(realpathSync(base) + sep), "Outside review");
      res.setHeader("Content-Type", types[extname(f)]);
      res.end(readFileSync(f));
    } catch {
      res.writeHead(404);
      res.end();
    }
  });
  await new Promise((ok, fail) => {
    server.once("error", fail);
    server.listen(port, "127.0.0.1", ok);
  });
  origin = "http://127.0.0.1:" + server.address().port;
  return {
    url: origin + "/",
    close: () => {
      server.close();
      server.closeAllConnections();
    },
  };
}
export async function checkWeb(dir, tiers, { collect = false } = {}) {
  const { chromium } = await import("playwright-core").catch(() => {
    throw Error("Install playwright-core and local Chrome for visual checks");
  });
  const browser = await chromium.launch({
    channel: "chrome",
    headless: true,
    args: ["--enable-unsafe-swiftshader"],
  });
  let host;
  try {
    host = await serve(dir);
    const result = {},
      errors = [];
    for (const tier of tiers) {
      const page = await browser.newPage({
        viewport: { width: 640, height: 640 },
      });
      page.on("pageerror", (e) => errors.push(e.message));
      page.on("console", (e) => {
        if (e.type() === "error" && !e.text().includes("favicon"))
          errors.push(e.text().slice(0, 300));
      });
      page.on("response", (r) => {
        if (!r.ok() && !r.url().includes("favicon")) errors.push(r.url());
      });
      await page.goto(host.url + "?capture=1&tier=" + tier);
      await page
        .waitForFunction(() => window.__sceneState?.ready, null, {
          timeout: 20000,
        })
        .catch(async () => {
          throw Error(
            "Review failed " +
              errors.join(" ") +
              (await page.locator("#loading").textContent()),
          );
        });
      const { active, renderInfo } = await page.evaluate(
        () => window.__sceneState,
      );
      assert(renderInfo.calls > 0 && renderInfo.triangles > 0, "Empty render");
      const id = resolve(dir, tier);
      const file = (mode) => id + "-" + mode + ".png";
      const frames = {};
      for (const [mode, ids] of [
        ["color", active],
        ["clay", []],
        ["partial", active.slice(0, Math.ceil(active.length / 2))],
      ]) {
        const frame = await page.evaluate(
          (ids) => window.__sceneState.frame(ids),
          ids,
        );
        writeFileSync(file(mode), Buffer.from(frame.split(",")[1], "base64"));
        frames[mode] = await difference(
          resolve(dir, "original-" + mode + ".png"),
          file(mode),
        );
      }
      const a = Object.values(frames);
      result[tier] = {
        renderInfo,
        frames,
        error: Math.max(...a.map((x) => x.error)),
        worstTile: Math.max(...a.map((x) => x.worstTile)),
      };
      if (collect) {
        const qa = await page.evaluate(() => {
          const s = window.__sceneState;
          const samples = [];
          for (const [clip, duration] of s.clips) {
            s.select(clip);
            for (const t of [0, duration / 2, duration]) {
              s.frame(s.active, t);
              samples.push([clip, t]);
            }
          }
          return samples.length;
        });
        await page.setViewportSize({ width: 390, height: 844 });
        await page.goto(host.url + "?compare=solo&tier=" + tier);
        await page.waitForFunction(() => window.__sceneState?.ready);
        await page.click("#reset");
        for (let i = 1; i <= active.length; i++) {
          await page.click("#next");
          const ok = await page.evaluate((n) => {
            const s = window.__sceneState;
            return (
              s.active.length === n &&
              s.reveal.every(([id, v]) => v === Number(s.active.includes(id)))
            );
          }, i);
          assert(ok, "Collection step " + i + " failed");
        }
        await page.click("#reset");
        await page.click("#next");
        await page.reload();
        await page.waitForFunction(() => window.__sceneState?.ready);
        assert(
          (await page.evaluate(() => window.__sceneState.active.length)) === 1,
          "Collection restore failed",
        );
        await page.click("#all");
        await page.screenshot({ path: resolve(dir, "mobile.png") });
        await page.click("#reset");
        assert(
          await page.evaluate(
            () =>
              !window.__sceneState.active.length &&
              window.__sceneState.reveal.every(([, v]) => v === 0),
          ),
          "Reset failed",
        );
        Object.assign(result[tier], {
          collected: active.length,
          sampledFrames: qa,
          restore: true,
          reset: true,
        });
      }
      await page.close();
    }
    assert(!errors.length, "Web errors " + errors.join(" "));
    return result;
  } finally {
    host?.close();
    await browser.close();
  }
}
