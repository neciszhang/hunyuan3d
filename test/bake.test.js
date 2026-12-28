import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync, mkdirSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { prepareBake, bakeAsset } from "../src/bake.js";
function fixture() {
  const dir = mkdtempSync(join(tmpdir(), "hunyuan-bake-"));
  writeFileSync(join(dir, "scene.blend"), "fixture");
  const request = join(dir, "request.json");
  writeFileSync(
    request,
    JSON.stringify({ input: "scene.blend", objects: ["sofa"] }),
  );
  return { dir, request };
}
test("bake resolves relative input and fingerprints source content and settings", () => {
  const { dir, request } = fixture();
  const a = prepareBake(request);
  assert.equal(a.input, join(dir, "scene.blend"));
  assert.equal(a.resolution, 1024);
  writeFileSync(join(dir, "scene.blend"), "changed");
  assert.notEqual(prepareBake(request).fingerprint, a.fingerprint);
  writeFileSync(
    request,
    JSON.stringify({
      input: "scene.blend",
      objects: ["sofa"],
      resolution: 512,
    }),
  );
  assert.equal(prepareBake(request).resolution, 512);
});
test("bake rejects ambiguous objects, oversized maps and misspelled configuration", () => {
  const { request } = fixture();
  for (const patch of [
    { objects: ["sofa", "sofa"] },
    { resolution: 2048 },
    { samples: 0 },
    { resoluton: 512 },
    { margin: 1000 },
    { objects: [] },
  ]) {
    writeFileSync(
      request,
      JSON.stringify({ input: "scene.blend", objects: ["sofa"], ...patch }),
    );
    assert.throws(() => prepareBake(request));
  }
});
test("bake refuses stale resume and existing unrelated output before launching Blender", () => {
  const { dir, request } = fixture(),
    out = join(dir, "out");
  mkdirSync(out);
  writeFileSync(join(out, "keep.txt"), "keep");
  assert.throws(() => bakeAsset({ request, out }), /new output directory/);
  writeFileSync(
    join(out, "bake-request.json"),
    JSON.stringify({ fingerprint: "stale" }),
  );
  assert.throws(
    () => bakeAsset({ request, out, resume: true }),
    /settings changed/,
  );
  assert.equal(readFileSync(join(out, "keep.txt"), "utf8"), "keep");
});

test("locked bake leaves existing request untouched", () => {
  const { dir, request } = fixture();
  const out = join(dir, "locked");
  mkdirSync(out);
  writeFileSync(join(out, ".bake.lock"), "other-process");
  writeFileSync(join(out, "bake-request.json"), "original");
  assert.throws(() => bakeAsset({ request, out, resume: true }), /locked/);
  assert.equal(
    readFileSync(join(out, "bake-request.json"), "utf8"),
    "original",
  );
});
