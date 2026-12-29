import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import sharp from "sharp";
import { digest } from "../src/provenance.js";
import { rank, regressions } from "../src/studio-optimize.js";
import { references, route, studio } from "../src/studio.js";
import { difference } from "../src/studio-qa.js";

test("same version requires actual studio flags and commands", async () => {
  const c = await studio("capabilities", []);
  assert(c.actions.includes("resume") && c.features.includes("clay-shader"));
  await assert.rejects(
    studio("plan", ["foo", "--recipe", "a", "--confirm-spend"]),
  );
});
test("quality gate protects local details and keeps source if no tier meets budget", () => {
  const rows = [
    ["original", 6, 0, 0],
    ["balanced", 3.9, 1, 4],
    ["compact", 3.5, 0.9, 14],
  ].map(([tier, bytes, error, worstTile]) => ({
    tier,
    bytes,
    error,
    worstTile,
    valid: true,
  }));
  assert.equal(rank(rows, { targetBytes: 4 }).tier, "balanced");
  assert.equal(rank(rows, { targetBytes: 3.6 }).tier, "original");
  assert.equal(rank(rows, { targetBytes: 3.6 }).withinBudget, false);
  assert.throws(() => rank(rows, { targetBytes: -1 }));
});
test("motion-only revision preserves geometry, adjacent assets, camera and material", () => {
  const a = {
      assets: { cat: { mesh: "a", motion: 1 }, star: { mesh: "b", motion: 2 } },
      camera: 1,
    },
    b = structuredClone(a);
  b.assets.cat.motion = 2;
  const allow = { cat: ["motion"] };
  assert.deepEqual(regressions(a, b, allow), []);
  b.camera = 3;
  b.assets.star.mesh = "c";
  assert.deepEqual(regressions(a, b, allow), ["camera", "star.mesh"]);
  assert.deepEqual(route({ allow, lock: "locked" }), [
    "animation",
    "optimization",
    "review",
  ]);
});
test("reference provenance, decoded duplicate, latest revision, review flag and drift", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "refs-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const views = {};
  for (const [angle, color] of Object.entries({
    front: "red",
    left: "yellow",
    back: "green",
  })) {
    const file = angle + ".png";
    const b = await sharp({
      create: { width: 20, height: 20, channels: 3, background: color },
    })
      .png()
      .toBuffer();
    writeFileSync(join(dir, file), b);
    views[angle] = {
      file,
      angle,
      verified: true,
      origin: "design",
      sha256: digest(b),
    };
  }
  const file = join(dir, "ref.json");
  function attempt() {
    writeFileSync(
      file,
      JSON.stringify({ versions: [{ revision: 1, approved: true, views }] }),
    );
    return references(file);
  }
  assert.equal((await attempt()).revision, 1);
  views.left.origin = "model-render";
  await assert.rejects(attempt(), /Unapproved/);
  views.left.origin = "supplement";
  views.left.angle = "right";
  await assert.rejects(attempt(), /Unverified/);
  views.left.angle = "left";
  views.left.file = "back.png";
  await assert.rejects(attempt(), /Changed/);
  views.left.sha256 = views.back.sha256;
  await assert.rejects(attempt(), /Duplicate/);
});
test("a small patch remains visible to local differences", async () => {
  const rect = await sharp({
    create: { width: 32, height: 32, channels: 3, background: "black" },
  })
    .png()
    .toBuffer();
  const image = sharp({
    create: { width: 512, height: 512, channels: 3, background: "white" },
  });
  const a = await image.clone().png().toBuffer(),
    b = await image
      .composite([{ input: rect, left: 0, top: 0 }])
      .png()
      .toBuffer();
  const q = await difference(a, b);
  assert(q.error < 1 && q.worstTile === 255 && q.darkPixels === 1024);
});

test("visual revision preserves the structured result without reporting a tool crash", async (t) => {
  const { spawnSync } = await import("node:child_process");
  const dir = mkdtempSync(join(tmpdir(), "scene-score-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, "review.json");
  writeFileSync(
    file,
    JSON.stringify({
      goal: 90,
      blockers: [],
      criteria: {
        lighting: {
          weight: 100,
          rating: 80,
          note: "local highlight",
          evidence: ["review.json"],
        },
      },
    }),
  );
  const r = spawnSync(
    process.execPath,
    ["bin/hunyuan3d.js", "scene", "score", file],
    { encoding: "utf8" },
  );
  assert.equal(r.status, 1);
  assert.equal(JSON.parse(r.stdout).status, "revise");
  assert.equal(r.stderr, "");
});
