import test from "node:test";
import assert from "node:assert/strict";
import {
  mkdtempSync,
  writeFileSync,
  rmSync,
  readFileSync,
  symlinkSync,
} from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { credits, sessionStamp, creditCommand } from "../src/credits.js";
import { studio } from "../src/studio.js";
const createdAt = "2026-01-01T00:00:00.000Z";
const api = (jobId, amount = 45) => ({
  schema: "tencent-cloud-ai3d-job.v2",
  createdAt,
  status: "DONE",
  jobId,
  result: { ResultCreditConsumed: amount },
});
const hub = (id, amount = 25) => ({
  schema: "tokenhub-3d.v1",
  createdAt,
  status: "completed",
  model: "hy-3d-3.6-flash",
  id,
  credits: amount,
});
function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), "credit-test-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return {
    dir,
    put: (name, state) => {
      let f = join(dir, name + ".json");
      writeFileSync(f, JSON.stringify(state));
      return f;
    },
  };
}
test("deduplicate by provider and task, ignore plans and downloads, retain zero receipts", async (t) => {
  const { dir, put } = fixture(t);
  const f = put("cup", api("same"));
  put("copy", api("same"));
  put("old", { ...api("same"), status: "RUN", result: null });
  put("flash", hub("same"));
  put("free", hub("other", 0));
  put("request", { credits: 500 });
  put("trace", {
    provider: "tencent-cloud-ai3d-sdk",
    jobId: "same",
    credits: 45,
  });
  put("download", { schema: "tencent-cloud-ai3d-download.v2", jobId: "same" });
  symlinkSync(dir, join(dir, "loop"));
  const r = await studio("credits", [dir, f]);
  assert.equal(r.total.credits, 70);
  assert.equal(r.total.completed, 3);
  assert.equal(r.duplicates, 2);
  assert.equal(r.byProvider.ai3d.credits, 45);
  assert.equal(r.byProvider.tokenhub.reportedJobs, 2);
  assert.equal(r.billingDeduction, null);
});
test("uncertain, rejected, failed and unreported states are separated, conflicts fail closed", (t) => {
  const { dir, put } = fixture(t);
  put("missing", { ...api("a"), result: {} });
  put("failed", { ...hub("b"), status: "failed", credits: undefined });
  put("rejected", { ...hub(), status: "rejected", credits: undefined });
  put("lost", { ...hub(), status: "unknown_submission" });
  put("pending", { ...api("c"), status: "RUN", result: null });
  put("bad", api("d", -1));
  put("conflict", hub("e", 45));
  put("conflict2", hub("e", 25));
  put("charged_failure", { ...api("f", 5), status: "FAIL" });
  put("convert", { ...api(undefined, 10), kind: "convert", requestId: "conv" });
  const r = credits([dir]).total;
  assert.deepEqual(r, {
    reportedJobs: 2,
    completed: 2,
    missingCredits: 1,
    conflicts: 2,
    failed: 2,
    pending: 1,
    uncertain: 1,
    rejected: 1,
    credits: 15,
  });
});
test("session boundaries do not attribute unmarked historical tasks", (t) => {
  const { dir, put } = fixture(t);
  const old = process.env.CODEX_THREAD_ID;
  t.after(() => {
    if (old === undefined) delete process.env.CODEX_THREAD_ID;
    else process.env.CODEX_THREAD_ID = old;
  });
  process.env.CODEX_THREAD_ID = "local-thread";
  put("active", { ...hub("one"), ...sessionStamp() });
  put("other", { ...hub("two"), ...sessionStamp("other") });
  put("legacy", api("old"));
  const r = creditCommand([dir, "--session", "current", "--details"]);
  assert.equal(r.total.credits, 25);
  assert.equal(r.unscoped, 1);
  assert.equal(r.excluded, 1);
  delete process.env.CODEX_THREAD_ID;
  assert.throws(
    () => creditCommand([dir, "--session", "current"]),
    /CODEX_THREAD_ID/,
  );
});
test("explicit time zones, inclusive start and exclusive end, safe output", (t) => {
  const { dir, put } = fixture(t);
  put("first", {
    ...api("private-task-id"),
    requestId: "private-request",
    result: { ResultCreditConsumed: 45, url: "private-url" },
  });
  put("late", { ...hub("other"), createdAt: "2026-01-01T01:00:00Z" });
  const output = join(dir, "report.json");
  const r = creditCommand([
    dir,
    "--since",
    "2026-01-01T08:00:00+08:00",
    "--until",
    "2026-01-01T01:00Z",
    "--details",
    "--out",
    output,
  ]);
  assert.equal(r.total.credits, 45);
  assert.doesNotMatch(readFileSync(output, "utf8"), /private-|credit-test-/);
  assert.throws(() => creditCommand([dir, "--out", output]), /EEXIST/);
  assert.throws(() => creditCommand([dir, "--since", "2026-01-01"]), /ISO/);
  assert.equal(credits([dir]).total.credits, 70);
});
test("project plan counts historical consumption separately from current submissions", async (t) => {
  const { dir, put } = fixture(t);
  put("state", api("receipt"));
  const f = put("project", { references: {}, creditSources: ["state.json"] });
  const plan = await studio("plan", [f]);
  assert.equal(plan.paidSubmissions, 0);
  assert.equal(plan.consumption.total.credits, 45);
  assert.equal(credits([dir]).total.credits, 45);
});
