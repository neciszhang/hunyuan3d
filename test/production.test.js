import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { plan, runBatch, latest } from "../src/batch.js";
import { digest, trace } from "../src/provenance.js";
import { budget } from "../src/scene.js";
import { operations } from "../src/operations.js";
function fixture() {
  const d = mkdtempSync(join(tmpdir(), "scene-offline-")),
    p = join(d, "batch.json"),
    r = join(d, "r.json"),
    out = join(d, "state");
  const body = {
    Model: "3.6",
    EnablePBR: true,
    FaceCount: 200000,
    ImageBase64: "@a",
    MultiViewImages: [{ ViewType: "back", ViewImageBase64: "@b" }],
  };
  const q = {
    provider: "ai3d-pro",
    creditLimit: 45,
    jobs: [{ id: "star", credits: 45, request: "r.json" }],
  };
  for (const f of ["a", "b"]) writeFileSync(join(d, f), f);
  writeFileSync(p, JSON.stringify(q));
  writeFileSync(r, JSON.stringify(body));
  return { q, p, r, d, out, body };
}
test("approved latest revision by content, no fallback on drift", () => {
  const { d, p } = fixture(),
    views = {
      front: { file: "a", sha256: digest("a") },
      back: { file: "b", sha256: digest("b") },
    };
  writeFileSync(
    p,
    JSON.stringify({
      versions: [
        { revision: 3, approved: false },
        { revision: 2, approved: true, views },
      ],
    }),
  );
  assert.equal(latest(p).revision, 2);
  writeFileSync(join(d, "b"), "changed");
  assert.throws(() => latest(p), /Changed/);
});
test("reject wrong provider, over budget, single image or duplicated views", () => {
  const { p, r, q, body } = fixture();
  assert.equal(plan(p).jobs[0].requestedModel, "3.6");
  for (const patch of [{ creditLimit: 44 }, { provider: "hub" }]) {
    writeFileSync(p, JSON.stringify({ ...q, ...patch }));
    assert.throws(() => plan(p));
  }
  writeFileSync(p, JSON.stringify(q));
  for (const v of [undefined, [{ ViewType: "back", ViewImageBase64: "@a" }]]) {
    writeFileSync(r, JSON.stringify({ ...body, MultiViewImages: v }));
    assert.throws(() => plan(p));
  }
});
test("mock resume retains references and model, never double submits", async () => {
  const { p, out, d } = fixture();
  let calls = 0,
    status = "RUN";
  const fake = {
    [operations.pro.submit]: async () => {
      calls++;
      return { JobId: "id" };
    },
    [operations.pro.query]: async () => ({
      Status: status,
      ResultCreditConsumed: 45,
    }),
  };
  const key = plan(p).planSha256;
  await assert.rejects(runBatch(p, out, "wrong", fake));
  assert.equal((await runBatch(p, out, key, fake)).pending, "star");
  status = "DONE";
  for (let i = 0; i < 2; i++)
    assert.equal((await runBatch(p, out, key, fake)).used, 45);
  assert.equal(calls, 1);
  const t = trace(JSON.parse(readFileSync(join(out, "star.json"))));
  assert.equal(t.requestedModel, "3.6");
  assert.equal(t.executedModel, null);
  assert.equal(t.refs.back.sha256, digest("b"));
  writeFileSync(join(d, "b"), "other");
  await assert.rejects(runBatch(p, out, key, fake));
});
test("ambiguous submission stays reserved", async () => {
  const { p, out } = fixture();
  let calls = 0;
  const fake = {
    [operations.pro.submit]: async () => {
      calls++;
      throw Error("timeout");
    },
  };
  for (let i = 0; i < 2; i++)
    await assert.rejects(runBatch(p, out, plan(p).planSha256, fake));
  assert.equal(calls, 1);
});
test("placed budget accounts for copies and minimum", () => {
  const assets = [
    { id: "a", area: 1, instances: 3, triangles: 80 },
    { id: "b", area: 4, triangles: 60 },
  ];
  assert.throws(() => budget({ assets, limit: 3 }));
  const b = budget({ assets, limit: 120 });
  assert.equal(b.assets[0].target * 3 + b.assets[1].target, 120);
});
test("selection rejects unapproved or changed candidates", async () => {
  const { select } = await import("../src/batch.js");
  const { p, d } = fixture();
  const c = { file: "a", version: 1, approved: false, sha256: digest("a") };
  function save() {
    writeFileSync(
      p,
      JSON.stringify({
        assets: [{ id: "a", reason: "silhouette", pick: 1, candidates: [c] }],
      }),
    );
  }
  save();
  assert.throws(() => select(p));
  c.approved = true;
  save();
  assert.equal(select(p)[0].version, 1);
  writeFileSync(join(d, "a"), "x");
  assert.throws(() => select(p));
});

test("eight-view native batch retains every approved angle and detects a missing one", () => {
  const { d, p, r, q, body } = fixture();
  const views = ["front", "left", "right", "back", "top", "bottom", "left_front", "right_front"];
  const refs = {};
  for (const view of views) {
    writeFileSync(join(d, view), view);
    refs[view] = { file: view, sha256: digest(view) };
  }
  const references = "approved.json";
  writeFileSync(join(d, references), JSON.stringify({
    requiredViews: views, versions: [{ revision: 1, approved: true, views: refs }],
  }));
  Object.assign(q.jobs[0], { requiredViews: views, references });
  writeFileSync(p, JSON.stringify(q));
  body.FaceCount = 2_000_000;
  body.ImageBase64 = "@front";
  body.MultiViewImages = views.slice(1).map((ViewType) => ({
    ViewType, ViewImageBase64: "@" + ViewType,
  }));
  writeFileSync(r, JSON.stringify(body));
  const [job] = plan(p).jobs;
  assert.equal(job.faceCount, 2_000_000);
  assert.deepEqual(Object.keys(job.refs), views);
  body.MultiViewImages.pop();
  writeFileSync(r, JSON.stringify(body));
  assert.throws(() => plan(p), /Missing required multiview/);
});
